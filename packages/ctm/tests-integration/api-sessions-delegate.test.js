'use strict';

// Route-level coverage for POST /api/sessions/delegate and GET
// /api/sessions/:id/worker-status -- the thin lib/api/sessions.js wrappers around
// lib/session-create/delegate-worker.js (unit-tested separately in
// tests/session-create-delegate-worker.test.js). This proves the HTTP shape: 201 body,
// 400/503 status+code mapping, and that the route is reachable only via lib/api-router.js
// (never the legacy handleApi chain -- tests/api-router-parity.test.js enforces that
// separately for every registered group).

const test = require('node:test');
const { describe } = test;
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const sessionsApi = require('../lib/api/sessions');
const { dispatchApi } = require('../lib/api-router');
const delegateWorker = require('../lib/session-create/delegate-worker');
const workerAdmission = require('../lib/worker-admission');
const { createRootPromptFlow } = require('../lib/root-prompt-flow');
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const { LATEST_QUALIFIED_CODEX_VERSION } = require('../lib/codex-harness-qualification');
const { testFetch } = require('../../../tools/test-http');

// Caller door:
// delegate, worker-resume, the single-worker ?wait_ms wait and the whole-set wait require
// `Authorization: Bearer <runtime token>` EVEN on loopback (a session id is a claim, not
// authentication); resolveRuntimeGoalToken reads CTM_TOKEN first, set in test.before.
const RUNTIME_TOKEN = 'test-runtime-token-' + 'a'.repeat(24);
const bearerHeaders = { authorization: `Bearer ${RUNTIME_TOKEN}` };
const dataDirEnv = { saved: undefined, dir: '' };

function fakeReqRes(method, pathname, { headers = {} } = {}) {
  const req = { method, headers, ctmAuth: { ok: true } };
  const res = {
    statusCode: null,
    body: null,
    writeHead(code) { this.statusCode = code; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
  const url = new URL(`http://127.0.0.1${pathname}`);
  return { req, res, url };
}

// A request that carries the runtime bearer (the four gated routes' happy path).
function bearerReqRes(method, pathname) {
  return fakeReqRes(method, pathname, { headers: { ...bearerHeaders } });
}

function noop() {}

test.before(() => {
  process.env.CTM_TOKEN = RUNTIME_TOKEN; // the bearer (never at module top level)
  // The whole-set wait reads back the worker-watch `.delivered` marker these reads write, so a
  // shared ~/.memda/data replays a past run's marker as "already delivered" (the wait then timed out).
  dataDirEnv.saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDirEnv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sessions-delegate-data-'));
  // lib/api-router.js is a singleton: register() runs once (a second throws); tests re-configure deps.
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: () => null,
    delegateWorker,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
  });
  sessionsApi.register();
});

test.after(() => {
  delete process.env.CTM_TOKEN;
  if (dataDirEnv.saved === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = dataDirEnv.saved;
  fs.rmSync(dataDirEnv.dir, { recursive: true, force: true });
});

test.beforeEach(() => {
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => {
      res.statusCode = status;
      res.body = payload;
    },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: () => null,
    delegateWorker,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
  });
  // The 400-code tests below exercise the REAL delegate-worker module (validation happens
  // before any of these deps are actually used), so it needs a minimal configure() too.
  delegateWorker.configure({
    getDataDir: () => require('node:os').tmpdir(),
    oauthProxyPort: () => 3459,
    findProjectConfig: () => null,
    listProviders: async () => [],
    oauthProxySupervisor: { isRunning: () => true, start: () => ({ ok: true, running: true }), waitForHealth: async () => true, pushRoutesNow: async () => {}, probeRoute: async () => ({ reachable: true }), mintWorkerToken: async () => 'ctmw_' + 'a'.repeat(32), revokeWorkerToken: async () => {}, extendWorkerToken: async () => {} },
    createSession: async (msg) => ({ id: msg.id }),
    getSession: () => null,
    dbModule: { getAgentSessionByCtmId: () => null },
  });
});

test('POST /api/sessions/delegate: 400 brief_missing when brief_path is missing', async () => {
  const { req, res, url } = bearerReqRes('POST', '/api/sessions/delegate');
  req._testBody = { cwd: '/tmp' };
  const matched = await dispatchApi(req, res, url);
  assert.equal(matched, true);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'brief_missing');
});

test('POST /api/sessions/delegate: 400 feature_off when CTM_DELEGATED_WORKERS=0', async () => {
  const prior = process.env.CTM_DELEGATED_WORKERS;
  process.env.CTM_DELEGATED_WORKERS = '0';
  try {
    const { req, res, url } = bearerReqRes('POST', '/api/sessions/delegate');
    req._testBody = { brief_path: '/tmp/brief.md', cwd: '/tmp' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'feature_off');
  } finally {
    if (prior === undefined) delete process.env.CTM_DELEGATED_WORKERS;
    else process.env.CTM_DELEGATED_WORKERS = prior;
  }
});

test('POST /api/sessions/delegate: 201 with the expected body shape on success', async () => {
  const fakeDelegate = {
    // `identity` ('marked'/'unmarked') must surface in the delegate response,
    // not only in a console.warn -- handleDelegateSession forwards createWorkerSession's
    // result verbatim, so this proves that pass-through.
    createWorkerSession: async (opts) => ({
      ctm_session_id: 'ctm-abc', agent_session_id: 'ctm-abc', report_path: '/tmp/r.md',
      route: 'anthropic-oauth', model: 'claude-sonnet-5', agent: 'claude', identity: 'marked',
    }),
    getWorkerStatus: delegateWorker.getWorkerStatus,
  };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: () => null,
    delegateWorker: fakeDelegate,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
  });

  const { req, res, url } = bearerReqRes('POST', '/api/sessions/delegate');
  req._testBody = { brief_path: '/tmp/brief.md', cwd: '/tmp' };
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.body, { ctm_session_id: 'ctm-abc', agent_session_id: 'ctm-abc', report_path: '/tmp/r.md', route: 'anthropic-oauth', model: 'claude-sonnet-5', agent: 'claude', identity: 'marked',
    lead_wake: 'wait', lead_wake_branch: 'no-caller', lead_next_step: require('../lib/session-create/lead-wake').LEAD_NEXT_STEP.wait }); // No lead harness resolved -> fail-safe 'wait'
});

test('POST /api/sessions/delegate: 503 proxy_unready surfaces as a DelegateError status', async () => {
  const fakeDelegate = {
    createWorkerSession: async () => { throw new delegateWorker.DelegateError('proxy_unready', 503, 'not healthy'); },
  };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: () => null,
    delegateWorker: fakeDelegate,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
  });

  const { req, res, url } = bearerReqRes('POST', '/api/sessions/delegate');
  req._testBody = { brief_path: '/tmp/brief.md', cwd: '/tmp' };
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error, 'proxy_unready');
});

// Caller door: the four caller-context routes refuse a loopback
// auto-admin request without the runtime bearer with 401 caller_unauthenticated (the
// next_step tells a real caller to go through the Memda MCP tools), and a wrong bearer
// is refused just the same. Plain worker-status (no wait_ms) and every other route keep
// today's bearer-free loopback behavior.
describe('caller door: the runtime bearer gates the four caller-context routes', () => {
  const NEXT_STEPS_TEXT = require('../lib/worker-failure-classify').NEXT_STEPS.caller_unauthenticated;

  test('POST /api/sessions/delegate without a bearer -> 401 caller_unauthenticated, handler never runs', async () => {
    let handlerRan = false;
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      delegateWorker: { createWorkerSession: async () => { handlerRan = true; return {}; } },
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: {},
    });
    const { req, res, url } = fakeReqRes('POST', '/api/sessions/delegate'); // no headers
    req._testBody = { brief_path: '/tmp/brief.md', cwd: '/tmp' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { error: 'caller_unauthenticated', next_step: NEXT_STEPS_TEXT });
    assert.equal(handlerRan, false, 'the delegate authority must never run without the bearer');
  });

  test('POST /api/sessions/delegate with a WRONG bearer -> 401 caller_unauthenticated', async () => {
    const { req, res, url } = fakeReqRes('POST', '/api/sessions/delegate', { headers: { authorization: 'Bearer not-the-runtime-token' } });
    req._testBody = { brief_path: '/tmp/brief.md', cwd: '/tmp' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { error: 'caller_unauthenticated', next_step: NEXT_STEPS_TEXT });
  });

  test('POST /api/sessions/:id/worker-resume without a bearer -> 401 caller_unauthenticated', async () => {
    let handlerRan = false;
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      delegateWorker: { resumeWorkerSession: async () => { handlerRan = true; return { accepted: true }; } },
      oauthProxySupervisor: {},
      dbModule: {},
    });
    const { req, res, url } = fakeReqRes('POST', '/api/sessions/worker-1/worker-resume'); // no headers
    req._testBody = { text: 'continue', clientMessageId: 'm1' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { error: 'caller_unauthenticated', next_step: NEXT_STEPS_TEXT });
    assert.equal(handlerRan, false, 'the resume authority must never run without the bearer');
  });

  test('GET worker-status?wait_ms without a bearer -> 401 caller_unauthenticated; without wait_ms the same route stays bearer-free', async () => {
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async () => ({}),
      getSession: () => null,
      delegateWorker: { getWorkerStatus: () => ({ status: 'working', generation: 1 }) },
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: {},
    });
    // wait_ms present, no bearer: refused at the door.
    const wait = fakeReqRes('GET', '/api/sessions/ctm-wait/worker-status?wait_ms=60000'); // no headers
    await dispatchApi(wait.req, wait.res, wait.url);
    assert.equal(wait.res.statusCode, 401);
    assert.deepEqual(wait.res.body, { error: 'caller_unauthenticated', next_step: NEXT_STEPS_TEXT });
    // No wait_ms: the ordinary status read keeps today's loopback auto-admin (no bearer).
    const plain = fakeReqRes('GET', '/api/sessions/ctm-wait/worker-status'); // no headers
    await dispatchApi(plain.req, plain.res, plain.url);
    assert.equal(plain.res.statusCode, 200);
    assert.equal(plain.res.body.status, 'working');
  });

  test('GET /api/sessions/workers/wait without a bearer -> 401 caller_unauthenticated', async () => {
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async () => ({}),
      getSession: (id) => (id === 'lead-live' ? { id, _workerGeneration: 1 } : null),
      delegateWorker: {
        getWorkerStatus: () => ({ status: 'working', generation: 1 }),
        resolveParentCtmSessionId: (deps, input) => ({ parent_ctm_session_id: input, parent_resolution: 'live' }),
        markAcknowledged: () => {}, markConsumed: () => {}, markAgentConsumed: () => {},
      },
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: { listWorkerSessionsByParent: () => [] },
    });
    const { req, res, url } = fakeReqRes('GET', '/api/sessions/workers/wait?lead_agent_session_id=lead-live&wait_ms=60000'); // no headers
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { error: 'caller_unauthenticated', next_step: NEXT_STEPS_TEXT });
  });

  test('a wrong bearer on the whole-set wait and the single-worker wait -> 401 caller_unauthenticated', async () => {
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async () => ({}),
      getSession: () => null,
      delegateWorker: {
        getWorkerStatus: () => ({ status: 'working', generation: 1 }),
        resolveParentCtmSessionId: () => ({ parent_ctm_session_id: 'lead-live', parent_resolution: 'live' }),
        markAcknowledged: () => {}, markConsumed: () => {}, markAgentConsumed: () => {},
      },
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: {},
    });
    const wrong = { authorization: 'Bearer definitely-wrong' };
    const whole = wholeSetReqRes('lead_agent_session_id=lead-live&wait_ms=60000', { headers: wrong });
    await dispatchApi(whole.req, whole.res, whole.url);
    assert.equal(whole.res.statusCode, 401);
    assert.deepEqual(whole.res.body, { error: 'caller_unauthenticated', next_step: NEXT_STEPS_TEXT });
    const single = waitReqRes('wait_ms=60000', { headers: wrong });
    await dispatchApi(single.req, single.res, single.url);
    assert.equal(single.res.statusCode, 401);
    assert.deepEqual(single.res.body, { error: 'caller_unauthenticated', next_step: NEXT_STEPS_TEXT });
  });

  test('the bearer rides a session the door lets through: with it, delegate reaches the handler (the 201 test above proves the positive path)', async () => {
    // Covered by the 201/503/400 delegate tests and every worker-resume/wait test in this
    // file, all of which now send the bearer; this block pins the negative side only.
    assert.ok(NEXT_STEPS_TEXT.length > 0);
  });

  // single-worker wait scope: a supplied lead_agent_session_id that does not resolve
  // leaves no scope to wait in -> 400 wait_scope_unresolved (the same body as the whole-set
  // wait), replacing the old "behaves exactly as today" contract for the lead-param leg.
  test('single-worker wait with an unresolvable lead_agent_session_id -> 400 wait_scope_unresolved (with the bearer)', async () => {
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async () => ({}),
      getSession: () => null,
      delegateWorker: {
        getWorkerStatus: () => ({ status: 'working', generation: 1 }),
        resolveParentCtmSessionId: () => ({ parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
        markAcknowledged: () => {}, markConsumed: () => {}, markAgentConsumed: () => {},
      },
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: {},
    });
    const { req, res, url } = waitReqRes('wait_ms=60000&lead_agent_session_id=nobody');
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { error: 'wait_scope_unresolved' });
  });

  // The single-worker wait is OWNED too. A lead that
  // RESOLVES live but is not the worker row's recorded parent gets 403 worker_not_owned
  // (the same next_step the resume path answers) -- never a silent wait in another lead's
  // scope. The owner's wait with the same param keeps working.
  test('single-worker wait with a resolved lead that is not the row parent -> 403 worker_not_owned; the owner wait still works', async () => {
    const workerRow = { ctm_session_id: 'ctm-wait', parent_ctm_session_id: 'lead-live' };
    let reads = 0;
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async () => ({}),
      getSession: () => null,
      delegateWorker: {
        // Terminal on the first read, so the OWNER leg answers immediately (woke_on
        // terminal) instead of parking on the 60 s wait.
        getWorkerStatus: () => { reads += 1; return { status: 'failed', generation: 1 }; },
        resolveParentCtmSessionId: (deps, input) => (input === 'lead-thread' || input === 'lead-live'
          ? { parent_ctm_session_id: 'lead-live', parent_resolution: 'live' }
          : input === 'other-lead-thread' ? { parent_ctm_session_id: 'other-lead', parent_resolution: 'live' }
            : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
        markAcknowledged: () => {}, markConsumed: () => {}, markAgentConsumed: () => {},
      },
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: { getWorkerSession: (id) => (id === 'ctm-wait' ? workerRow : null) },
    });
    // Another live lead: resolves, but the row records a different parent.
    const other = waitReqRes('wait_ms=60000&lead_agent_session_id=other-lead-thread');
    await dispatchApi(other.req, other.res, other.url);
    assert.equal(other.res.statusCode, 403);
    assert.deepEqual(other.res.body, { error: 'worker_not_owned', next_step: require('../lib/worker-failure-classify').NEXT_STEPS.worker_not_owned });
    assert.equal(reads, 0, 'the refused wait never reached a status read');
    // The owner's wait with the same param still works (no 403, the ordinary read runs).
    const owner = waitReqRes('wait_ms=60000&lead_agent_session_id=lead-live');
    await dispatchApi(owner.req, owner.res, owner.url);
    assert.equal(owner.res.statusCode, 200, JSON.stringify(owner.res.body));
    assert.equal(reads, 2, 'the owner wait reached the status read (the wait read + the response read)');
  });

  // The continuation's worker_not_owned blocked result carries
  // http_status 403, and handleWorkerResume maps it (the generic blocked-result mapping:
  // an integer http_status wins) so the body keeps the code and the next_step.
  test('POST worker-resume maps the continuation\'s worker_not_owned result to 403 with next_step', async () => {
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      delegateWorker: {
        resumeWorkerSession: async (id) => ({
          accepted: false, code: 'worker_not_owned', status: 'blocked',
          message: 'Only the lead that created this worker can resume it.', http_status: 403,
          next_step: require('../lib/worker-failure-classify').NEXT_STEPS.worker_not_owned,
          ctm_session_id: id,
        }),
      },
      oauthProxySupervisor: {}, dbModule: {},
    });
    const { req, res, url } = bearerReqRes('POST', '/api/sessions/worker-1/worker-resume');
    req._testBody = { text: 'continue', clientMessageId: 'mcp-cross-lead', parent_agent_session_id: 'other-lead' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'worker_not_owned');
    assert.equal(res.body.next_step, 'Only the lead that created this worker can resume or wait on it; ask that lead, or delegate your own worker.');
  });
});

test('GET /api/sessions/:id/worker-status: returns the delegate-worker status shape', async () => {
  const fakeDelegate = {
    getWorkerStatus: (id) => ({ status: 'working', report_path: '', report_present: false, turns: 0, last_activity_at: 0 }),
  };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: fakeDelegate,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
  });

  const { req, res, url } = fakeReqRes('GET', '/api/sessions/ctm-abc/worker-status');
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'working');
});

// The status read repairs a dead-but-unstamped
// worker BEFORE it derives a status, and a repair that throws never fails the read.
test('GET /api/sessions/:id/worker-status: repairs the worker row exactly once, before getWorkerStatus', async () => {
  const order = [];
  const fakeDelegate = {
    repairExitedWorkerRow: (id) => { order.push(['repair', id]); return 'retired'; },
    getWorkerStatus: (id) => { order.push(['status', id]); return { status: 'report_ready', report_path: '', report_present: false, turns: 1, last_activity_at: 0 }; },
  };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: fakeDelegate,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
  });

  const { req, res, url } = fakeReqRes('GET', '/api/sessions/ctm-repair/worker-status');
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'report_ready');
  assert.deepEqual(order, [['repair', 'ctm-repair'], ['status', 'ctm-repair']], 'the repair runs exactly once, before the status reader');
});

test('GET /api/sessions/:id/worker-status: a repair that throws still answers 200 with the status payload', async () => {
  const fakeDelegate = {
    repairExitedWorkerRow: () => { throw new Error('db busy'); },
    getWorkerStatus: () => ({ status: 'exited', report_path: '', report_present: false, turns: 0, last_activity_at: 0 }),
  };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: fakeDelegate,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
  });

  const { req, res, url } = fakeReqRes('GET', '/api/sessions/ctm-repair-throws/worker-status');
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'exited');
});

// memda_worker_status
// needs the report text itself, not just report_present -- ?include_report=1 appends
// report_text (capped at 64 KB) when the report file is present.
test('GET /api/sessions/:id/worker-status?include_report=1: appends report_text when the report is present', async () => {
  const fakeDelegate = {
    getWorkerStatus: () => ({
      status: 'report_ready', report_path: '/tmp/fake-report.md', report_present: true, turns: 2, last_activity_at: 1,
    }),
  };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: fakeDelegate,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
    fs: { promises: { readFile: async () => Buffer.from('# Report\n\nAll tests passed.') } },
  });

  const { req, res, url } = fakeReqRes('GET', '/api/sessions/ctm-abc/worker-status?include_report=1');
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.report_text, '# Report\n\nAll tests passed.');
  assert.equal(res.body.report_text_truncated, false);
});

test('GET /api/sessions/:id/worker-status?include_report=1: caps report_text at 64 KB', async () => {
  const oversized = Buffer.alloc(64 * 1024 + 200, 'a');
  const fakeDelegate = {
    getWorkerStatus: () => ({
      status: 'report_ready', report_path: '/tmp/fake-report.md', report_present: true, turns: 2, last_activity_at: 1,
    }),
  };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: fakeDelegate,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
    fs: { promises: { readFile: async () => oversized } },
  });

  // ctm-cap, not ctm-abc: a generation's text is handed over once per process (a repeat read of another test's id answers report_already_returned, not the text).
  const { req, res, url } = fakeReqRes('GET', '/api/sessions/ctm-cap/worker-status?include_report=1');
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 200);
  assert.equal(Buffer.byteLength(res.body.report_text, 'utf8'), 64 * 1024);
  assert.equal(res.body.report_text_truncated, true);
});

test('GET /api/sessions/:id/worker-status: omits report_text without ?include_report=1', async () => {
  const fakeDelegate = {
    getWorkerStatus: () => ({
      status: 'report_ready', report_path: '/tmp/fake-report.md', report_present: true, turns: 2, last_activity_at: 1,
    }),
  };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: fakeDelegate,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
    fs: { promises: { readFile: async () => { throw new Error('must not be called'); } } },
  });

  const { req, res, url } = fakeReqRes('GET', '/api/sessions/ctm-abc/worker-status');
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 200);
  assert.equal('report_text' in res.body, false);
});

// A status read of a `report_ready` worker must
// never acknowledge it -- the ack grace is scoped to failed/exited only. Covers both with
// and without ?include_report=1 (the report_ready + include_report=1 path is the SEPARATE
// consumed_at fast path, exercised in tests/worker-retention.test.js, and does not
// go through markAcknowledged at all).
test('GET /api/sessions/:id/worker-status: report_ready never calls markAcknowledged, with or without include_report', async () => {
  const ackCalls = [];
  const fakeDelegate = {
    getWorkerStatus: () => ({
      status: 'report_ready', report_path: '/tmp/fake-report.md', report_present: true, turns: 2, last_activity_at: 1, report_source: 'report',
    }),
    markAcknowledged: (id) => ackCalls.push(id),
    markConsumed: () => {},
  };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: fakeDelegate,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
    fs: { promises: { readFile: async () => Buffer.from('# Report') } },
  });

  {
    const { req, res, url } = fakeReqRes('GET', '/api/sessions/ctm-abc/worker-status');
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 200);
  }
  {
    const { req, res, url } = fakeReqRes('GET', '/api/sessions/ctm-abc/worker-status?include_report=1');
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 200);
  }
  assert.deepEqual(ackCalls, [], 'report_ready must never be acknowledged -- consumption (markConsumed) is its only retention path');
});

test('GET /api/sessions/:id/worker-status: a failed status read still calls markAcknowledged exactly once', async () => {
  const ackCalls = [];
  const fakeDelegate = {
    getWorkerStatus: () => ({
      status: 'failed', report_path: '/tmp/fake-report.md', report_present: false, turns: 1, last_activity_at: 1, failure: { class: 'terminal' },
    }),
    markAcknowledged: (id) => ackCalls.push(id),
  };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: fakeDelegate,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
  });
  const { req, res, url } = fakeReqRes('GET', '/api/sessions/ctm-xyz/worker-status');
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(ackCalls, ['ctm-xyz']);
});

// Security fix (path traversal via GET /api/sessions/:id/worker-status?include_report=1):
// the route regex `^\/api\/sessions\/([^/]+)\/worker-status$`
// matches the RAW url (an encoded `%2F` has no literal `/`, so it passes), and the handler
// decodeURIComponent()s the captured segment BEFORE calling delegate-worker.js's
// getWorkerStatus() -- these exercise the REAL delegate-worker module (not a fakeDelegate)
// end to end through dispatchApi, so the route's decode + the module's own validation are
// both proven together, exactly as a real request would traverse them.
test('GET /api/sessions/:id/worker-status: an encoded path-traversal id is rejected 400 before any report file is ever read (real delegate-worker, no fakeDelegate)', async () => {
  // Sandbox: dataDir/worker-reports/ is where a legitimate report lives; secret.md sits
  // OUTSIDE dataDir entirely (two levels up from worker-reports/) -- the exact shape the
  // pre-fix code would have resolved a `../../secret` id to and then read via
  // ?include_report=1.
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-status-traversal-'));
  const dataDir = path.join(sandboxRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(sandboxRoot, 'secret.md'), 'TOP-SECRET-SHOULD-NEVER-LEAK');

  delegateWorker.configure({
    getDataDir: () => dataDir,
    oauthProxyPort: () => 3459,
    findProjectConfig: () => null,
    listProviders: async () => [],
    oauthProxySupervisor: { isRunning: () => true, start: () => ({ ok: true, running: true }), waitForHealth: async () => true, pushRoutesNow: async () => {}, probeRoute: async () => ({ reachable: true }), mintWorkerToken: async () => 'ctmw_' + 'a'.repeat(32), revokeWorkerToken: async () => {}, extendWorkerToken: async () => {} },
    createSession: async (msg) => ({ id: msg.id }),
    getSession: () => null,
    dbModule: { getAgentSessionByCtmId: () => null },
  });

  const traversalId = '../../secret'; // resolves to sandboxRoot/secret.md once `.md` is appended
  const { req, res, url } = fakeReqRes('GET', `/api/sessions/${encodeURIComponent(traversalId)}/worker-status?include_report=1`);
  await dispatchApi(req, res, url);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'session_invalid');
  assert.equal('report_text' in res.body, false, 'no report content of any kind may appear');
  assert.equal(JSON.stringify(res.body).includes('TOP-SECRET'), false, 'the sentinel file content must never leak into the response');
});

test('GET /api/sessions/:id/worker-status: a plain non-uuid id is rejected 400 (real delegate-worker)', async () => {
  const { req, res, url } = fakeReqRes('GET', '/api/sessions/not-a-uuid/worker-status');
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'session_invalid');
});

test('GET /api/sessions/:id/worker-status: a valid uuid-shaped id still works (real delegate-worker)', async () => {
  const validId = '5e555a3c-5e55-47b4-879a-fb2c06d59fba';
  delegateWorker.configure({
    getDataDir: () => require('node:os').tmpdir(),
    oauthProxyPort: () => 3459,
    findProjectConfig: () => null,
    listProviders: async () => [],
    oauthProxySupervisor: { isRunning: () => true, start: () => ({ ok: true, running: true }), waitForHealth: async () => true, pushRoutesNow: async () => {}, probeRoute: async () => ({ reachable: true }), mintWorkerToken: async () => 'ctmw_' + 'a'.repeat(32), revokeWorkerToken: async () => {}, extendWorkerToken: async () => {} },
    createSession: async (msg) => ({ id: msg.id }),
    getSession: () => null,
    // getWorkerStatus also reads worker_sessions now (identity +
    // parent_ctm_session_id), alongside the still-used agent_sessions row (status).
    dbModule: { getAgentSessionByCtmId: () => null, getWorkerSession: () => null },
  });

  const { req, res, url } = fakeReqRes('GET', `/api/sessions/${validId}/worker-status`);
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.error, undefined);
});

test('POST /api/sessions/:id/submit-prompt: rejects a running worker before token extension or prompt submission', async () => {
  let extendedWith = null;
  const workerSession = { agentRole: 'worker', _workerToken: 'ctmw_' + 'a'.repeat(32) };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: () => workerSession,
    delegateWorker,
    oauthProxySupervisor: {
      extendWorkerToken: async (token) => { extendedWith = token; },
    },
    dbModule: {},
    submitRootPromptHttp: async () => ({ ok: true, status: 'accepted' }),
  });

  const { req, res, url } = fakeReqRes('POST', '/api/sessions/ctm-abc/submit-prompt');
  req._testBody = { text: 'fix the thing', clientMessageId: 'm1' };
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'worker_busy');
  assert.equal(extendedWith, null);
});

test('POST /api/sessions/:id/submit-prompt: rejects a terminal worker with worker_terminal', async () => {
  let extended = false;
  let submitted = false;
  const workerSession = { agentRole: 'worker', _workerToken: 'ctmw_' + 'a'.repeat(32), _exitCode: 0 };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: () => workerSession,
    delegateWorker,
    oauthProxySupervisor: { extendWorkerToken: async () => { extended = true; } },
    dbModule: {},
    submitRootPromptHttp: async () => { submitted = true; return { ok: true, status: 'accepted' }; },
  });
  const { req, res, url } = fakeReqRes('POST', '/api/sessions/ctm-abc/submit-prompt');
  req._testBody = { text: 'continue after exit', clientMessageId: 'm1' };
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'worker_terminal');
  assert.equal(extended, false);
  assert.equal(submitted, false);
});

// A resume to a worker whose
// route is throttled is refused with the SAME 503 route_throttled body the create path
// uses -- never a 202/token-extend/submitPromptToSession call.
describe('POST /api/sessions/:id/submit-prompt: delegated workers must use worker-resume', () => {
  test.beforeEach(() => {
    workerAdmission._reset();
  });
  test.afterEach(() => {
    workerAdmission._reset();
  });

  test('a throttled worker is rejected as worker_busy before token extension or prompt submission', async () => {
    workerAdmission.admit('anthropic-oauth');
    workerAdmission.onWorkerEnd('anthropic-oauth', { class: 'transient', http_status: 429 });
    workerAdmission.admit('anthropic-oauth');
    workerAdmission.onWorkerEnd('anthropic-oauth', { class: 'transient', http_status: 429 });

    let extended = false;
    let submitCalled = false;
    const workerSession = { agentRole: 'worker', _workerToken: 'ctmw_' + 'a'.repeat(32), _workerAlias: 'anthropic-oauth' };
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => workerSession,
      delegateWorker,
      oauthProxySupervisor: { extendWorkerToken: async () => { extended = true; } },
      dbModule: {},
      submitRootPromptHttp: async () => { submitCalled = true; return { ok: true, status: 'accepted' }; },
    });

    const { req, res, url } = fakeReqRes('POST', '/api/sessions/ctm-abc/submit-prompt');
    req._testBody = { text: 'resume please', clientMessageId: 'm1' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'worker_busy');
    assert.equal(extended, false, 'the token must never be extended on the generic endpoint');
    assert.equal(submitCalled, false, 'submitPromptToSession must never be called for a worker');
  });

  test('a quota-held worker is rejected by the generic endpoint before token extension', async () => {
    workerAdmission.admit('anthropic-oauth');
    workerAdmission.onWorkerEnd('anthropic-oauth', { class: 'quota', retry_after_ms: 900_000 });
    const workerSession = { agentRole: 'worker', _workerToken: 'ctmw_' + 'a'.repeat(32), _workerAlias: 'anthropic-oauth' };
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => workerSession,
      delegateWorker,
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: {},
      submitRootPromptHttp: async () => ({ ok: true, status: 'accepted' }),
    });
    const { req, res, url } = fakeReqRes('POST', '/api/sessions/ctm-abc/submit-prompt');
    req._testBody = { text: 'resume please', clientMessageId: 'm1' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'worker_busy');
  });

  test('an unthrottled worker is rejected without changing admission state', async () => {
    workerAdmission.admit('anthropic-oauth'); // a pure read: creates no hold
    const before = JSON.stringify(workerAdmission.snapshot());

    const workerSession = { agentRole: 'worker', _workerToken: 'ctmw_' + 'a'.repeat(32), _workerAlias: 'anthropic-oauth' };
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => workerSession,
      delegateWorker,
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: {},
      submitRootPromptHttp: async () => ({ ok: true, status: 'accepted' }),
    });

    const { req, res, url } = fakeReqRes('POST', '/api/sessions/ctm-abc/submit-prompt');
    req._testBody = { text: 'resume please', clientMessageId: 'm1' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'worker_busy');
    assert.equal(JSON.stringify(workerAdmission.snapshot()), before, 'generic submit does not start a worker or touch admission');
  });

  test('a non-worker session is unaffected -- no admission check at all', async () => {
    const plainSession = { agentRole: '' };
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => plainSession,
      delegateWorker,
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: {},
      submitRootPromptHttp: async () => ({ ok: true, status: 'accepted' }),
    });
    const { req, res, url } = fakeReqRes('POST', '/api/sessions/ctm-abc/submit-prompt');
    req._testBody = { text: 'hello', clientMessageId: 'm1' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 202);
  });
});

// Design rule: the HTTP
// body's worker options must reach createWorkerSession as camelCase.
test('POST /api/sessions/delegate: worker options reach createWorkerSession as camelCase', async () => {
  let capturedOpts = null;
  const fakeDelegate = {
    createWorkerSession: async (opts) => {
      capturedOpts = opts;
      return {
        ctm_session_id: 'ctm-abc', agent_session_id: 'ctm-abc', report_path: '/tmp/r.md',
        route: 'anthropic-oauth', model: 'claude-sonnet-5', agent: 'claude', identity: 'marked',
      };
    },
  };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: () => null,
    delegateWorker: fakeDelegate,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
  });

  const { req, res, url } = bearerReqRes('POST', '/api/sessions/delegate');
  req._testBody = {
    brief_path: '/tmp/brief.md', cwd: '/tmp',
    agent: 'codex', harness: 'codex-cli', worker_profile: 'implementation',
    mcp_servers: ['memda'], inherit_user_settings: true, effort: 'high',
  };
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 201);
  assert.deepEqual(capturedOpts.mcpServers, ['memda']);
  assert.equal(capturedOpts.inheritUserSettings, true);
  assert.equal(capturedOpts.effort, 'high');
  assert.equal(capturedOpts.agent, 'codex');
  assert.equal(capturedOpts.harness, 'codex-cli');
  assert.equal(capturedOpts.workerProfile, 'implementation');
});

// The create-path exit handler in lib/session-create/response.js now
// revokes a worker's proxy token exactly once, mirroring server.js's attached-path
// handler -- exercised directly against the exported, injectable helper (see the module's
// own comment: it exists so this test can spy without reconstructing onPtyExit's full
// free-variable closure graph).
test('create-path exit revokes a worker token exactly once (spy)', async () => {
  const { _revokeWorkerTokenOnCreatePathExit } = require('../lib/session-create/response');
  let calls = 0;
  let revokedWith = null;
  const spySupervisor = {
    revokeWorkerToken: async (token) => { calls += 1; revokedWith = token; },
  };
  const workerSession = { agentRole: 'worker', _workerToken: 'ctmw_' + 'b'.repeat(32) };

  _revokeWorkerTokenOnCreatePathExit(workerSession, spySupervisor);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(calls, 1, 'revokeWorkerToken must fire exactly once');
  assert.equal(revokedWith, workerSession._workerToken);
});

test('create-path exit is a no-op for a non-worker session (no token to revoke)', async () => {
  const { _revokeWorkerTokenOnCreatePathExit } = require('../lib/session-create/response');
  let calls = 0;
  const spySupervisor = { revokeWorkerToken: async () => { calls += 1; } };
  const leadSession = { agentRole: undefined, _workerToken: undefined };

  _revokeWorkerTokenOnCreatePathExit(leadSession, spySupervisor);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(calls, 0);
});

test('revoke is best-effort -- a rejecting supervisor never throws out of the exit handler', async () => {
  const { _revokeWorkerTokenOnCreatePathExit } = require('../lib/session-create/response');
  const spySupervisor = { revokeWorkerToken: async () => { throw new Error('proxy unreachable'); } };
  const workerSession = { agentRole: 'worker', _workerToken: 'ctmw_' + 'c'.repeat(32) };

  assert.doesNotThrow(() => _revokeWorkerTokenOnCreatePathExit(workerSession, spySupervisor));
  await new Promise((resolve) => setImmediate(resolve));
});

// HTTP-level: GET /api/sessions/:id/worker-status?include_report=1
// returns the last-message text with report_source when the report file itself is
// absent -- the SAME include_report param and 64 KB cap the report-present path already
// used, just reading a different file (real delegate-worker module, no fakeDelegate).
test('GET /api/sessions/:id/worker-status?include_report=1: report absent + last-message present -> report_text from last-message, report_source last_message', async () => {
  const validId = '5e555a20-5e55-4ccf-8df7-f0219ccaef07';
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-lastmsg-'));
  const reportsDir = path.join(dataDir, 'worker-reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.writeFileSync(path.join(reportsDir, `${validId}.last.md`), 'the codex worker last message');

  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: () => null,
    delegateWorker,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
    fs,
  });
  delegateWorker.configure({
    getDataDir: () => dataDir,
    oauthProxyPort: () => 3459,
    findProjectConfig: () => null,
    listProviders: async () => [],
    oauthProxySupervisor: { isRunning: () => true, start: () => ({ ok: true, running: true }), waitForHealth: async () => true, pushRoutesNow: async () => {}, probeRoute: async () => ({ reachable: true }), mintWorkerToken: async () => 'ctmw_' + 'a'.repeat(32), revokeWorkerToken: async () => {}, extendWorkerToken: async () => {} },
    createSession: async (msg) => ({ id: msg.id }),
    getSession: () => ({ _exitCode: 0 }),
    dbModule: { getAgentSessionByCtmId: () => ({ agent_role: 'worker' }), getWorkerSession: () => ({ parent_ctm_session_id: '' }) },
  });

  const { req, res, url } = fakeReqRes('GET', `/api/sessions/${validId}/worker-status?include_report=1`);
  await dispatchApi(req, res, url);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'exited');
  assert.equal(res.body.report_present, false);
  assert.equal(res.body.report_source, 'last_message');
  assert.equal(res.body.report_text, 'the codex worker last message');

  fs.rmSync(dataDir, { recursive: true, force: true });
});

// Every routed resume used to
// 400 client_message_id_required because packages/agent/memory/ctm-context-client.js's resumeWorker
// posted no clientMessageId. It now mints one before every call (see
// packages/agent/tests/ctm-context-client-delegate.test.js for that half); this proves the CTM side
// of the contract -- the real route handler (lib/api/sessions.js's handleSubmitPrompt,
// dispatched through lib/api-router.js exactly like production) accepts an
// agentSessionKernel.normalizeClientMessageId-valid id with 202, and a stubbed
// submitPromptToSession (standing in for server.js's real one, per agent-session-kernel.js's
// own regex) asserts the id it receives is never empty/malformed -- the 400 this route can
// still produce for a caller that omits clientMessageId is exercised too, to show the ONLY
// thing that changed is what the MCP path now sends, not the route's own contract.
const { normalizeClientMessageId } = require('../lib/agent-session-kernel');

test('POST /api/sessions/:id/submit-prompt accepts an mcp-minted clientMessageId with 202 (real route handler)', async () => {
  let receivedClientMessageId = null;
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: () => null,
    delegateWorker,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
    submitRootPromptHttp: async (req, url, sessionId, options) => {
      receivedClientMessageId = options.clientMessageId;
      assert.equal(req.method, 'POST');
      assert.equal(url.pathname, `/api/sessions/${sessionId}/submit-prompt`);
      assert.equal(options.text, 'please also fix the lint');
      // The exact assertion server.js's real submitPromptToSession makes: a falsy
      // normalizeClientMessageId result is what today produces the
      // 400 client_message_id_required this task closes off for the MCP path.
      assert.ok(normalizeClientMessageId(options.clientMessageId), 'clientMessageId must pass the kernel regex');
      return { ok: true, status: 'accepted' };
    },
  });

  const { req, res, url } = fakeReqRes('POST', '/api/sessions/worker-1/submit-prompt');
  req._testBody = { text: 'please also fix the lint', clientMessageId: `mcp-${require('node:crypto').randomUUID()}`, source: 'mcp' };
  await dispatchApi(req, res, url);

  assert.equal(res.statusCode, 202);
  assert.deepEqual(res.body, { ok: true, status: 'accepted' });
  assert.ok(normalizeClientMessageId(receivedClientMessageId));
});

test('real IncomingMessage body completion preserves the actual Root capture and accepted HTTP response', async (t) => {
  const Database = require('better-sqlite3');
  const { readFileSync } = require('node:fs');
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const bodyReaderSource = extractFunctionSource(serverSource, 'readJsonRequestBody', { kind: 'function' }).text;
  const bodyReaderContext = { Buffer, JSON, Promise };
  vm.createContext(bodyReaderContext);
  vm.runInContext(`${bodyReaderSource}\nthis.readJsonRequestBody = readJsonRequestBody;`, bodyReaderContext);

  const nativeDb = new Database(':memory:');
  t.after(() => nativeDb.close());
  const instanceId = 'api-body-lifecycle-fixture';
  const scope = {
    databaseHandle: nativeDb, dbPath: ':memory:', instanceId,
    isCurrent: () => true,
    parent: { execute: async () => ({ ok: false }) },
    deliveryFor: () => null,
  };
  const commandRuntime = {
    captureRootPromptCoordinator: () => scope,
    freshHttpContext: async () => ({
      ok: true, auth: { authenticated: true, source: 'fixture' },
      actualInstanceId: instanceId, namespace: { instanceId, namespaceHash: 'a'.repeat(64) },
    }),
  };
  const rootFlow = createRootPromptFlow({
    commandRuntime,
    getDb: () => nativeDb,
    getInstanceId: () => instanceId,
    runReadPoolOp: async () => null,
    captureTerminalTarget: () => null,
    createSubmissionRecord: async () => null,
    runtimeInputBase: (_sessionId, _session, input) => input,
    recordRuntimeAccepted: async () => false,
    preflight: () => null,
    buildWritePayload: (_session, text) => text,
    deliverTerminal: async () => ({ ok: true }),
    storeStatus: async () => null,
    markUnresolved: async () => null,
    sendWsJson: () => {},
    maxPromptBytes: 1024 * 1024,
  });
  let captureState = null;
  let afterBodyState = null;
  let actualFlowResult = null;
  const snapshotRequestState = (req, res) => ({
    requestDestroyed: req.destroyed === true,
    requestAborted: req.aborted === true,
    requestComplete: req.complete === true,
    socketDestroyed: req.socket.destroyed === true,
    responseDestroyed: res.destroyed === true,
    responseEnded: res.writableEnded === true,
  });
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => {
      const encoded = JSON.stringify(payload || {});
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(encoded),
      });
      res.end(encoded);
      return payload;
    },
    readJsonRequestBody: bodyReaderContext.readJsonRequestBody,
    getSession: () => null,
    delegateWorker,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
    captureRootPromptHttpScope: (req, url, res) => {
      captureState = snapshotRequestState(req, res);
      return rootFlow.captureHttpScope(req, url, res);
    },
    submitRootPromptHttp: async (req, url, sessionId, options) => {
      afterBodyState = snapshotRequestState(req, options.response);
      actualFlowResult = await rootFlow.submitHttp(req, url, sessionId, {
        ...options,
        clientMessageId: `remote-v2:${'a'.repeat(64)}`,
      });
      // Isolate the route's response guard from admission: this controlled accepted
      // result proves whether the real HTTP adapter can still answer after body EOF.
      return { ok: true, status: 'accepted', clientMessageId: options.clientMessageId };
    },
  });

  let testPort = 0; // bind port 0: pick-then-bind raced other processes (EADDRINUSE)
  const httpServer = http.createServer((req, res) => {
    const requestUrl = new URL(req.url || '/', `http://127.0.0.1:${testPort}`);
    void dispatchApi(req, res, requestUrl).catch(() => {
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    });
  });
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });
  testPort = httpServer.address().port;
  t.after(async () => new Promise((resolve) => httpServer.close(resolve)));

  let response = null;
  try {
    response = await testFetch(`http://127.0.0.1:${testPort}/api/sessions/http-lifecycle-session/submit-prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'lifecycle-only fixture prompt', clientMessageId: 'lifecycle-public-id' }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch { /* a missing response is asserted below without forwarding socket details */ }
  const responseBody = response ? await response.json() : null;
  assert.ok(captureState, 'the actual route captured its real IncomingMessage before reading the body');
  assert.ok(afterBodyState?.requestComplete, 'the production body reader completed the real request');
  assert.equal(afterBodyState.requestAborted, false, 'the real client did not abort the request');
  assert.equal(afterBodyState.socketDestroyed, false, 'the real request socket remained live');
  assert.equal(afterBodyState.responseDestroyed, false, 'the real response remained writable');
  const lifecycleOutcomes = [
    {
      criterion: 'actual Root flow capture remains current after body completion',
      passed: actualFlowResult?.code === 'invalid_client_message_id',
      observedCode: String(actualFlowResult?.code || 'no-result').slice(0, 64),
    },
    {
      criterion: 'actual HTTP handler writes the accepted 202 response',
      passed: response?.status === 202,
      observedStatus: Number.isInteger(response?.status) ? response.status : 0,
    },
  ];
  assert.ok(lifecycleOutcomes.every((outcome) => outcome.passed), JSON.stringify({
    captureState, afterBodyState, lifecycleOutcomes,
  }));
  assert.deepEqual(responseBody, { ok: true, status: 'accepted', clientMessageId: 'lifecycle-public-id' });
});

async function createIncomingMessageLifecycleFixture(t, submitRootPromptHttp) {
  const Database = require('better-sqlite3');
  const nativeDb = new Database(':memory:');
  const instanceId = 'api-incoming-message-lifecycle';
  const scope = {
    databaseHandle: nativeDb, dbPath: ':memory:', instanceId,
    isCurrent: () => nativeDb.open === true,
    parent: { execute: async () => ({ ok: false }) },
    deliveryFor: () => null,
  };
  const commandRuntime = {
    captureRootPromptCoordinator: () => scope,
    freshHttpContext: async () => ({ ok: true, actualInstanceId: instanceId,
      namespace: { instanceId, namespaceHash: 'b'.repeat(64) } }),
  };
  const rootFlow = createRootPromptFlow({
    commandRuntime, getDb: () => nativeDb, getInstanceId: () => instanceId,
    runReadPoolOp: async () => null, captureTerminalTarget: () => null,
    createSubmissionRecord: async () => null, runtimeInputBase: (_sid, _session, input) => input,
    recordRuntimeAccepted: async () => false, preflight: () => null,
    buildWritePayload: (_session, text) => text, deliverTerminal: async () => ({ ok: true }),
    storeStatus: async () => null, markUnresolved: async () => null, sendWsJson: () => {},
    maxPromptBytes: 1024 * 1024,
  });
  const lifecycle = { captures: [], afterBody: [], submitCalls: 0, sendStatuses: [], responseClosed: [] };
  let captureResolve;
  let responseCloseResolve;
  let handlerCompleteResolve;
  const captured = new Promise((resolve) => { captureResolve = resolve; });
  const responseClosed = new Promise((resolve) => { responseCloseResolve = resolve; });
  const handlerCompleted = new Promise((resolve) => { handlerCompleteResolve = resolve; });
  const snapshot = (req, res) => ({
    requestDestroyed: req.destroyed === true,
    requestAborted: req.aborted === true,
    requestComplete: req.complete === true,
    socketDestroyed: req.socket.destroyed === true,
    responseDestroyed: res.destroyed === true,
    responseEnded: res.writableEnded === true,
  });
  sessionsApi.configure({
    readJsonRequestBody: async (req) => {
      let raw = '';
      for await (const chunk of req) raw += Buffer.from(chunk).toString('utf8');
      return JSON.parse(raw);
    },
    sendJsonResponse: (res, status, payload) => {
      lifecycle.sendStatuses.push(status);
      const encoded = JSON.stringify(payload || {});
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded) });
      res.end(encoded);
      return payload;
    },
    getSession: () => null, delegateWorker,
    oauthProxySupervisor: { extendWorkerToken: async () => {} }, dbModule: {},
    captureRootPromptHttpScope: (req, url, res) => {
      lifecycle.captures.push(snapshot(req, res));
      res.once('close', () => {
        lifecycle.responseClosed.push(snapshot(req, res));
        responseCloseResolve();
      });
      const handle = rootFlow.captureHttpScope(req, url, res);
      captureResolve({ req, res, handle });
      return handle;
    },
    submitRootPromptHttp: async (req, url, sessionId, options) => {
      lifecycle.submitCalls += 1;
      lifecycle.afterBody.push(snapshot(req, options.response));
      return submitRootPromptHttp({ req, url, sessionId, options, rootFlow, lifecycle });
    },
  });
  let port = 0; // bound to port 0 below; see the note in the test above
  const server = http.createServer((req, res) => {
    void dispatchApi(req, res, new URL(req.url || '/', `http://127.0.0.1:${port}`))
      .catch(() => { if (!res.headersSent && !res.destroyed) { res.writeHead(500); res.end(); } })
      .finally(() => handlerCompleteResolve());
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  port = server.address().port;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    nativeDb.close();
  });
  return { url: `http://127.0.0.1:${port}`, server, rootFlow, lifecycle, captured, responseClosed, handlerCompleted };
}

test('real aborted incomplete HTTP body never submits Root prompt or writes a response', async (t) => {
  const fixture = await createIncomingMessageLifecycleFixture(t, async () => ({ ok: true, status: 'accepted' }));
  const request = http.request(`${fixture.url}/api/sessions/incomplete-body-session/submit-prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
  });
  request.on('error', () => {});
  request.flushHeaders();
  request.write('{"text":"incomplete');
  const serverSide = await fixture.captured;
  const requestClosed = new Promise((resolve) => request.once('close', resolve));
  request.destroy();
  await requestClosed;
  await fixture.responseClosed;
  await fixture.handlerCompleted;

  const state = fixture.lifecycle.responseClosed.at(-1);
  assert.equal(fixture.lifecycle.submitCalls, 0, JSON.stringify({ captures: fixture.lifecycle.captures, state }));
  assert.deepEqual(fixture.lifecycle.sendStatuses, []);
  assert.ok(state.requestAborted || (state.requestDestroyed && !state.requestComplete), JSON.stringify(state));
  assert.equal(state.socketDestroyed, true);
  assert.equal(state.responseDestroyed, true);
  assert.equal(serverSide.handle != null, true);
});

test('real closed HTTP response revokes a held Root reply after request body completion', async (t) => {
  let submitStartedResolve;
  let releaseSubmitResolve;
  const submitStarted = new Promise((resolve) => { submitStartedResolve = resolve; });
  const releaseSubmit = new Promise((resolve) => { releaseSubmitResolve = resolve; });
  const fixture = await createIncomingMessageLifecycleFixture(t, async ({ req, url, sessionId, options, rootFlow }) => {
    submitStartedResolve({ req, url, sessionId, options, rootFlow });
    await releaseSubmit;
    return { ok: true, status: 'accepted' };
  });
  const abort = new AbortController();
  const responsePromise = testFetch(`${fixture.url}/api/sessions/closed-response-session/submit-prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'closed response fixture', clientMessageId: 'closed-response-public-id' }),
    signal: abort.signal,
  }).catch(() => null);
  const held = await submitStarted;
  abort.abort();
  await responsePromise;
  await fixture.responseClosed;
  releaseSubmitResolve();
  await fixture.handlerCompleted;

  const flowProbe = await held.rootFlow.submitHttp(held.req, held.url, held.sessionId, {
    ...held.options, clientMessageId: `remote-v2:${'c'.repeat(64)}`,
  });
  assert.equal(flowProbe.code, 'remote_command_auth_unavailable',
    'the actual Root HTTP scope rejects a held continuation after its original socket closes');
  assert.equal(fixture.lifecycle.afterBody[0].requestComplete, true);
  assert.equal(fixture.lifecycle.afterBody[0].requestAborted, false);
  assert.equal(fixture.lifecycle.sendStatuses.length, 0, 'a closed client receives no late 202');
  assert.equal(fixture.lifecycle.responseClosed.at(-1).socketDestroyed, true);
  assert.equal(fixture.lifecycle.responseClosed.at(-1).responseDestroyed, true);
});

test('without a clientMessageId the route still 400s client_message_id_required (the bug this task closes off for the MCP path, not the route itself)', async () => {
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: () => null,
    delegateWorker,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
    submitRootPromptHttp: async (_req, _url, _sessionId, options) => {
      if (!normalizeClientMessageId(options.clientMessageId)) {
        return { ok: false, status: 'blocked', code: 'client_message_id_required', message: 'A client message id is required.' };
      }
      return { ok: true, status: 'accepted' };
    },
  });

  const { req, res, url } = fakeReqRes('POST', '/api/sessions/worker-1/submit-prompt');
  req._testBody = { text: 'go', source: 'http' };
  await dispatchApi(req, res, url);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'client_message_id_required');
});

// A 409 blocker body from the real route shape (submitPromptToSession's own
// {ok:false, status:'blocked', code, message} result, mapped to 409 by handleSubmitPrompt
// for any non-message/size code) round-trips through the HTTP layer unchanged -- proving
// packages/agent/memory/ctm-context-client.js's resumeWorker (tested in
// packages/agent/tests/ctm-context-client-delegate.test.js) has a real body to relay verbatim, not
// a shape it invents.
test('a 409 blocker (session_busy) body is exactly {ok:false, status, code, message}', async () => {
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: () => null,
    delegateWorker,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
    submitRootPromptHttp: async () => ({
      ok: false,
      status: 'blocked',
      code: 'session_busy',
      message: 'a turn is already running',
    }),
  });

  const { req, res, url } = fakeReqRes('POST', '/api/sessions/worker-1/submit-prompt');
  req._testBody = { text: 'retry', clientMessageId: `mcp-${require('node:crypto').randomUUID()}`, source: 'mcp' };
  await dispatchApi(req, res, url);

  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.body, {
    ok: false,
    status: 'blocked',
    code: 'session_busy',
    message: 'a turn is already running',
  });
});

// Lifecycle: admission gates POST /api/sessions/delegate's LAUNCH itself
// (delegate-worker.js's createWorkerSession calls admission.admit() right after the route
// alias is resolved), so these exercise the REAL delegate-worker module end to end -- same
// setup pattern as the "real delegate-worker" tests above -- rather than a fakeDelegate.
describe('Lifecycle: per-route admission', () => {
  let briefDir;
  let briefPath;

  test.before(() => {
    briefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-admission-brief-'));
    briefPath = path.join(briefDir, 'brief.md');
    fs.writeFileSync(briefPath, '# Brief\n\n## Files owned\n\n- `src/example.js`\n');
  });

  test.beforeEach(() => {
    workerAdmission._reset();
    const liveSessions = new Map();
    // Caller door: a LIVE lead to delegate from (the door refuses callerless creates);
    // the lead's cwd is the brief dir, so the cwd check passes.
    liveSessions.set('lead-ctm-id', { id: 'lead-ctm-id', cwd: briefDir });
    delegateWorker.configure({
      getDataDir: () => require('node:os').tmpdir(),
      oauthProxyPort: () => 3459,
      findProjectConfig: () => null,
      listProviders: async () => [],
      oauthProxySupervisor: { isRunning: () => true, start: () => ({ ok: true, running: true }), waitForHealth: async () => true, pushRoutesNow: async () => {}, probeRoute: async () => ({ reachable: true }), mintWorkerToken: async () => 'ctmw_' + 'a'.repeat(32), revokeWorkerToken: async () => {}, extendWorkerToken: async () => {} },
      // The fake keeps the session it 'created' so getSession finds it, like the real server.
      createSession: async (msg) => { liveSessions.set(msg.id, { id: msg.id }); return { id: msg.id }; },
      getSession: (id) => liveSessions.get(id) || null,
      dbModule: { getAgentSessionByCtmId: () => null, getWorkerSession: () => null },
    });
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      delegateWorker,
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: {},
    });
  });

  test.afterEach(() => {
    workerAdmission._reset();
  });

  test('two 429-ending workers on the default alias -> a third POST /api/sessions/delegate 503s route_throttled with exactly reason/retry_after_ms/until/recent_throttles/route; one refusal line is logged; a different alias still admits', async () => {
    workerAdmission.onWorkerEnd('anthropic-oauth', { class: 'transient', http_status: 429 });
    workerAdmission.onWorkerEnd('anthropic-oauth', { class: 'transient', http_status: 429 });

    const { req, res, url } = bearerReqRes('POST', '/api/sessions/delegate');
    req._testBody = { brief_path: briefPath, cwd: briefDir, parent_agent_session_id: 'lead-ctm-id' };
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => { warns.push(args.join(' ')); };
    try {
      await dispatchApi(req, res, url);
    } finally {
      console.warn = origWarn;
    }

    assert.equal(res.statusCode, 503);
    assert.deepEqual(Object.keys(res.body).sort(), ['detail', 'error', 'reason', 'recent_throttles', 'retry_after_ms', 'route', 'until']);
    assert.equal(res.body.error, 'route_throttled');
    assert.equal(res.body.reason, 'recent_429s');
    assert.equal(res.body.recent_throttles, 2);
    assert.equal(res.body.route, 'anthropic-oauth');
    assert.ok(res.body.retry_after_ms > 0, 'retry_after_ms must be > 0');
    assert.equal(new Date(res.body.until).toISOString(), res.body.until);
    assert.equal(warns.filter((line) => line.startsWith('[worker-admission] refused create on')).length, 1, warns.join('\n'));

    // A distinct alias never saw a 429 -- admit() on it directly (the built-in alias needs
    // no route push/probe; a second alias would, which is out of scope for this route-level
    // test) proves the module-level isolation the HTTP layer inherits from worker-admission.js.
    assert.equal(workerAdmission.admit('some-other-route').ok, true);
  });

  test('GET /api/sessions/delegate/admission: returns worker-admission.js\'s snapshot() verbatim', async () => {
    workerAdmission.admit('anthropic-oauth');
    workerAdmission.onWorkerEnd('zai-default', { class: 'transient', http_status: 429 });
    workerAdmission.onWorkerEnd('zai-default', { class: 'transient', http_status: 429 });
    assert.equal(workerAdmission.admit('zai-default').ok, false);

    const { req, res, url } = fakeReqRes('GET', '/api/sessions/delegate/admission');
    await dispatchApi(req, res, url);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, workerAdmission.snapshot());
    assert.deepEqual(res.body['anthropic-oauth'], { recent_throttles: 0, throttled_until: null, quota_held: false, reason: null, refusals: 0, last_refusal_at: null });
    assert.equal(res.body['zai-default'].recent_throttles, 2);
    assert.equal(res.body['zai-default'].reason, 'recent_429s');
    assert.equal(res.body['zai-default'].refusals, 1);
    assert.equal(typeof res.body['zai-default'].last_refusal_at, 'string');
    assert.equal(typeof res.body['zai-default'].throttled_until, 'string');
  });

  // Model-picker: GET
  // /api/sessions/delegate/parent canonicalises a lead's provider/CTM id with the SAME resolver
  // createWorkerSession uses, so Memda finds the session delegate-model preference of the lead.
  describe('GET /api/sessions/delegate/parent', () => {
    const Database = require('better-sqlite3');
    let coreDb;
    test.before(() => {
      coreDb = new Database(':memory:');
      coreDb.exec('CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, provider_resume_id TEXT)');
      coreDb.prepare('INSERT INTO agent_sessions VALUES (?, ?, ?)').run('codex-thread-1', 'ctm-owner', '');
    });
    test.after(() => { coreDb.close(); });
    test.beforeEach(() => {
      sessionsApi.configure({
        sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
        readJsonRequestBody: async (req) => req._testBody || {},
        getSession: (id) => (id === 'ctm-live' ? { id } : null),
        delegateWorker,
        oauthProxySupervisor: { extendWorkerToken: async () => {} },
        dbModule: { getDomainDb: () => coreDb },
      });
    });
    const get = async (query) => {
      const { req, res, url } = fakeReqRes('GET', `/api/sessions/delegate/parent${query}`);
      assert.equal(await dispatchApi(req, res, url), true);
      return res;
    };

    test('a live CTM session id resolves to itself, a provider thread id to its owning tab, anything else is unresolved', async () => {
      // Every answer also carries the applied native launch metadata -- 'unknown' here,
      // because these fixtures describe no live session (see the block below for the known
      // projection, its whitelist and its leak check).
      assert.deepEqual((await get('?agent_session_id=ctm-live')).body,
        { parent_ctm_session_id: 'ctm-live', parent_resolution: 'live', native_subagent_launch: { state: 'unknown' } });
      assert.deepEqual((await get('?agent_session_id=codex-thread-1')).body,
        { parent_ctm_session_id: 'ctm-owner', parent_resolution: 'owner', native_subagent_launch: { state: 'unknown' } });
      const unknown = await get('?agent_session_id=nobody');
      assert.equal(unknown.statusCode, 200);
      assert.deepEqual(unknown.body, { parent_ctm_session_id: '', parent_resolution: 'unresolved', native_subagent_launch: { state: 'unknown' } });
    });

    test('400 agent_session_id_invalid when the id is missing, too long or has control characters', async () => {
      for (const query of ['', '?agent_session_id=', `?agent_session_id=${'x'.repeat(161)}`, '?agent_session_id=a%0Ab']) {
        const res = await get(query);
        assert.equal(res.statusCode, 400, query);
        assert.equal(res.body.error, 'agent_session_id_invalid');
      }
    });

    test('only GET is registered: a POST does not reach the parent lookup', async () => {
      const { req, res, url } = fakeReqRes('POST', '/api/sessions/delegate/parent');
      req._testBody = {};
      assert.equal(await dispatchApi(req, res, url), false);
      assert.equal(res.statusCode, null);
    });

    // The same
    // response adds native_subagent_launch -- the resolved LIVE lead's APPLIED public subagent_pick
    // (what its running process forces), never today's saved preference. Everything a session
    // object carries beyond the whitelist must stay behind: these sentinels stand in for env,
    // argv, tokens and private paths.
    const NATIVE_LAUNCH_SENTINELS = ['sk-lead-secret-sentinel', 'ctmw_lead_token_sentinel', '/Users/' + 'lead' + '/.codex/auth.json', '--sandbox-argv-sentinel'];

    const configureWithLiveSession = (session) => sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: (id) => (id === 'ctm-live' ? session : null),
      delegateWorker,
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: { getDomainDb: () => coreDb },
    });

    test('a live lead with an applied native pick projects exactly the whitelisted descriptor, with no env/argv/token/path leak', async () => {
      configureWithLiveSession({
        id: 'ctm-live',
        agentType: 'codex',
        _providerId: 'codex',
        cmd: `codex ${NATIVE_LAUNCH_SENTINELS[3]}`,
        env: { ANTHROPIC_API_KEY: NATIVE_LAUNCH_SENTINELS[0] },
        _leadRouteTokenOwnership: { token: NATIVE_LAUNCH_SENTINELS[1] },
        configPath: NATIVE_LAUNCH_SENTINELS[2],
        // The public projection provider-process.js stamps at spawn (projectSubagentPick): the
        // launch-time class/model/effort, plus source/origin which must NOT be re-exposed.
        subagent_pick: { kind: 'native', model: 'model-a', effort: 'high', source: 'session', origin: 'memda' },
      });
      const res = await get('?agent_session_id=ctm-live');
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body, {
        parent_ctm_session_id: 'ctm-live',
        parent_resolution: 'live',
        native_subagent_launch: { state: 'known', agent: 'codex', kind: 'native', model: 'model-a', effort: 'high' },
      });
      assert.deepEqual(Object.keys(res.body.native_subagent_launch), ['state', 'agent', 'kind', 'model', 'effort']);
      for (const sentinel of NATIVE_LAUNCH_SENTINELS) {
        assert.equal(JSON.stringify(res.body).includes(sentinel), false, sentinel);
      }
    });

    test('a pre-v50 null effort stays null (unknown), the Claude inherit class projects its empty model, and a thread-resolved live owner projects the same way', async () => {
      configureWithLiveSession({
        id: 'ctm-live', agentType: 'claude', subagent_pick: { kind: 'native', model: 'opus', effort: null, source: 'session', origin: 'mirror' },
      });
      assert.deepEqual((await get('?agent_session_id=ctm-live')).body.native_subagent_launch,
        { state: 'known', agent: 'claude', kind: 'native', model: 'opus', effort: null });
      configureWithLiveSession({ id: 'ctm-live', agentType: 'claude', subagent_pick: { kind: 'inherit', model: '', effort: null } });
      assert.deepEqual((await get('?agent_session_id=ctm-live')).body.native_subagent_launch,
        { state: 'known', agent: 'claude', kind: 'inherit', model: '', effort: null });
      // The Codex lead identifies itself with its provider thread id, so the resolver answers
      // 'owner'; the owner tab is live and its applied pick is what the running process forces.
      sessionsApi.configure({
        sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
        readJsonRequestBody: async (req) => req._testBody || {},
        getSession: (id) => (id === 'ctm-owner' ? { id, agentType: 'codex', subagent_pick: { kind: 'routed', model: 'glm-5.2', effort: null } } : null),
        delegateWorker,
        oauthProxySupervisor: { extendWorkerToken: async () => {} },
        dbModule: { getDomainDb: () => coreDb },
      });
      const owner = await get('?agent_session_id=codex-thread-1');
      assert.equal(owner.body.parent_resolution, 'owner');
      assert.deepEqual(owner.body.native_subagent_launch, { state: 'known', agent: 'codex', kind: 'routed', model: 'glm-5.2', effort: null });
    });

    test('a live recognized-agent lead with no applied pin reports its HARNESS with an unknown pin; only a non-native agent or an unresolved id reports no agent', async () => {
      // The lead's own harness is known independently of any pick, so a live Codex lead with no
      // pin still says 'codex' -- an unknown pin proves nothing about the model, and the harness
      // alone is what refuses a cross-harness native request downstream.
      const noPin = { state: 'unknown', agent: 'codex' };
      configureWithLiveSession({ id: 'ctm-live', agentType: 'codex' });
      assert.deepEqual((await get('?agent_session_id=ctm-live')).body.native_subagent_launch, noPin);
      configureWithLiveSession({ id: 'ctm-live', agentType: 'codex', subagent_pick: { kind: 'none', reason: 'read_failed' } });
      assert.deepEqual((await get('?agent_session_id=ctm-live')).body.native_subagent_launch, noPin);
      // A DeepSeek Harness lead reports its harness too, so Memda keys its ladder 'dsh' and refuses native picks.
      configureWithLiveSession({ id: 'ctm-live', agentType: 'dsh' });
      assert.deepEqual((await get('?agent_session_id=ctm-live')).body.native_subagent_launch, { state: 'unknown', agent: 'dsh' });
      configureWithLiveSession({ id: 'ctm-live', agentType: 'codex', subagent_pick: { kind: 'unservable', model: '', effort: null, reason: 'model_metadata_unavailable' } });
      assert.deepEqual((await get('?agent_session_id=ctm-live')).body.native_subagent_launch, noPin);
      // The unapplied classes and the agent-less fixtures keep the same two-key shape, nothing more.
      assert.deepEqual(Object.keys(noPin).sort(), ['agent', 'state']);
      // A session that is not a native-subagent lead at all: the pick is not read as a codex/claude
      // launch just because a pick object is present, and no harness is claimed either.
      configureWithLiveSession({ id: 'ctm-live', agentType: 'gemini', subagent_pick: { kind: 'native', model: 'model-a', effort: 'high' } });
      assert.deepEqual((await get('?agent_session_id=ctm-live')).body.native_subagent_launch, { state: 'unknown' });
      // A pick whose model is not a bounded token is not echoed as a known pin either ("don't echo
      // malformed pin values"): the harness survives, the value does not.
      configureWithLiveSession({ id: 'ctm-live', agentType: 'codex', subagent_pick: { kind: 'native', model: 'm'.repeat(201), effort: 'high' } });
      assert.deepEqual((await get('?agent_session_id=ctm-live')).body.native_subagent_launch, noPin);
      // Control characters are the same: sanitized out of the value, never echoed, harness kept.
      configureWithLiveSession({ id: 'ctm-live', agentType: 'codex', subagent_pick: { kind: 'native', model: 'model\u0000a', effort: 'hi\u001bgh' } });
      const control = await get('?agent_session_id=ctm-live');
      assert.deepEqual(control.body.native_subagent_launch, noPin);
      assert.equal(JSON.stringify(control.body).includes('model\\u0000a'), false, 'a malformed pin value is never echoed');
      // The resolver's own unresolved answer carries no session to read.
      assert.deepEqual((await get('?agent_session_id=nobody')).body.native_subagent_launch, { state: 'unknown' });
    });

    test('a live session that becomes unreadable after resolution is unknown and the read-only route still answers 200', async () => {
      // The resolver's own read decides parent_resolution (unchanged); the launch-metadata read
      // that follows it is the additive one, and a throw there must leave 'unknown' rather than
      // turn a read-only lookup into an error.
      let reads = 0;
      sessionsApi.configure({
        sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
        readJsonRequestBody: async (req) => req._testBody || {},
        getSession: (id) => {
          if (id !== 'ctm-live') return null;
          reads += 1;
          if (reads > 1) throw new Error('session read failed');
          return { id, agentType: 'codex', subagent_pick: { kind: 'native', model: 'model-a', effort: 'high' } };
        },
        delegateWorker,
        oauthProxySupervisor: { extendWorkerToken: async () => {} },
        dbModule: { getDomainDb: () => coreDb },
      });
      const res = await get('?agent_session_id=ctm-live');
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body, { parent_ctm_session_id: 'ctm-live', parent_resolution: 'live', native_subagent_launch: { state: 'unknown' } });
    });
  });

  test('a successful create on an unheld route returns 201 and records no hold or refusal', async () => {
    const { req, res, url } = bearerReqRes('POST', '/api/sessions/delegate');
    req._testBody = { brief_path: briefPath, cwd: briefDir, parent_agent_session_id: 'lead-ctm-id' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    const snap = workerAdmission.snapshot()['anthropic-oauth'];
    assert.equal(snap.recent_throttles, 0);
    assert.equal(snap.refusals, 0);
    assert.equal(snap.reason, null);
  });

  // Lifecycle: releaseAdmissionOnExit is the ONE helper both PTY-exit
  // branches (server.js's attached path, response.js's create path via the same import)
  // call -- mirrors the token-revoke spy tests above, same reason (exercise the exact
  // exported function without reconstructing either onExit closure's full free-variable
  // graph).
  test('releaseAdmissionOnExit: a 429-ending worker session records a throttle', () => {
    const workerSession = {
      agentRole: 'worker',
      _workerAlias: 'anthropic-oauth',
      _workerTurnCounter: { terminal: { ok: false, http_status: 429, message: 'rate limited', subtype: '' } },
    };
    delegateWorker.releaseAdmissionOnExit(workerSession, 1);
    const snap = workerAdmission.snapshot();
    assert.equal(snap['anthropic-oauth'].recent_throttles, 1, 'a 429 terminal-error ending must record a throttle');
  });

  test('releaseAdmissionOnExit: a clean exit (exitCode 0, no terminal) records no throttle', () => {
    const workerSession = { agentRole: 'worker', _workerAlias: 'anthropic-oauth', _workerTurnCounter: null };
    delegateWorker.releaseAdmissionOnExit(workerSession, 0);
    const snap = workerAdmission.snapshot();
    assert.equal(snap['anthropic-oauth'].recent_throttles, 0);
  });

  test('releaseAdmissionOnExit: a no-op for a non-worker session and for a worker with no alias stamped', () => {
    assert.equal(workerAdmission.snapshot()['anthropic-oauth'], undefined);
    delegateWorker.releaseAdmissionOnExit({ agentRole: undefined, _workerAlias: 'anthropic-oauth' }, 1);
    delegateWorker.releaseAdmissionOnExit({ agentRole: 'worker', _workerAlias: '' }, 1);
    assert.equal(workerAdmission.snapshot()['anthropic-oauth'], undefined, 'neither call must touch admission state');
  });
});

describe('dedicated worker continuation and generation probe routes', () => {
  test('POST /api/sessions/:id/worker-resume forwards correction and client id to the authority', async () => {
    const calls = [];
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      delegateWorker: { resumeWorkerSession: async (...args) => { calls.push(args); return { accepted: true, code: '', status: 'starting', ctm_session_id: 'worker-1', generation: 2, agent_consumed: false }; } },
      oauthProxySupervisor: {}, dbModule: {},
    });
    const { req, res, url } = bearerReqRes('POST', '/api/sessions/worker-1/worker-resume');
    req._testBody = { text: 'continue the fix', clientMessageId: 'mcp-client-1', worker_profile: 'implementation' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 202);
    // The route now also forwards the optional
    // parent_agent_session_id (the caller identity the nesting check needs); absent here.
    // extraLeases and ownedPaths ride through too (both absent here).
    assert.deepEqual(calls, [['worker-1', { message: 'continue the fix', clientMessageId: 'mcp-client-1', workerProfile: 'implementation', parentAgentSessionId: undefined, extraLeases: undefined, callerToolUseId: undefined, ownedPaths: undefined, callerLead: undefined, externalLeadState: undefined, remoteIsLoopback: false }]]); // the ext: lead fields ride every resume; a test req has no loopback socket.
    assert.equal(res.body.generation, 2);
    assert.equal(res.body.agent_consumed, false);
  });

  test('POST worker-resume forwards extra_leases and maps extra_leases_invalid to 400', async () => {
    const calls = [];
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      delegateWorker: { resumeWorkerSession: async (...args) => {
        calls.push(args);
        const extra = args[1].extraLeases;
        return extra === 2
          ? { accepted: true, code: '', status: 'starting', ctm_session_id: 'worker-1', generation: 6, agent_consumed: false }
          : { accepted: false, code: 'extra_leases_invalid', status: 'blocked', message: 'extra_leases must be an integer from 1 to 4.', ctm_session_id: 'worker-1', http_status: 400 };
      } },
      oauthProxySupervisor: {}, dbModule: {},
    });
    const { req, res, url } = bearerReqRes('POST', '/api/sessions/worker-1/worker-resume');
    req._testBody = { text: 'continue', clientMessageId: 'mcp-extra-2', extra_leases: 2 };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 202);
    assert.deepEqual(calls[0][1].extraLeases, 2, 'extra_leases reaches the authority');
    assert.equal(res.body.generation, 6);

    const { req: req2, res: res2, url: url2 } = bearerReqRes('POST', '/api/sessions/worker-1/worker-resume');
    req2._testBody = { text: 'continue', clientMessageId: 'mcp-extra-9', extra_leases: 9 };
    await dispatchApi(req2, res2, url2);
    assert.equal(res2.statusCode, 400, 'extra_leases_invalid maps to HTTP 400');
    assert.equal(res2.body.code, 'extra_leases_invalid');
    assert.equal(res2.body.message, 'extra_leases must be an integer from 1 to 4.');
  });

  test('POST worker-resume maps task_lease_ceiling to 409 with the refusal evidence in the body', async () => {
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      delegateWorker: { resumeWorkerSession: async () => ({
        accepted: false, code: 'task_lease_ceiling', status: 'blocked', ctm_session_id: 'worker-1', http_status: 409,
        message: 'This task used every lease it is allowed (8 of 8).',
        next_step: 'This helper has used every request it may use without the owner (lease.headroom_requests is 0). Tell the user in one plain sentence what the helper is working on, what it has finished, and what it has cost (spend_usd), and ask whether to keep it running; only on their yes, resume with extra_leases.',
        lease: { current: 8, ceiling: 8 }, task_requests: 2592, base_requests: 324, spend_usd: 2.48,
      }) },
      oauthProxySupervisor: {}, dbModule: {},
    });
    const { req, res, url } = bearerReqRes('POST', '/api/sessions/worker-1/worker-resume');
    req._testBody = { text: 'continue', clientMessageId: 'mcp-ceiling' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 409, 'task_lease_ceiling maps to HTTP 409');
    assert.equal(res.body.code, 'task_lease_ceiling');
    assert.equal(res.body.next_step, 'This helper has used every request it may use without the owner (lease.headroom_requests is 0). Tell the user in one plain sentence what the helper is working on, what it has finished, and what it has cost (spend_usd), and ask whether to keep it running; only on their yes, resume with extra_leases.');
    assert.deepEqual(res.body.lease, { current: 8, ceiling: 8 });
    assert.equal(res.body.task_requests, 2592);
    assert.equal(res.body.base_requests, 324);
    assert.equal(res.body.spend_usd, 2.48, 'the 409 body carries the task total spent');
  });

  test('POST /api/sessions/delegate/probe returns generation evidence from the authority', async () => {
    const calls = [];
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      delegateWorker: { probeWorkerRoute: async (input) => { calls.push(input); return { generation_succeeded: true, http_status: 200 }; } },
      oauthProxySupervisor: {}, dbModule: {},
    });
    const { req, res, url } = fakeReqRes('POST', '/api/sessions/delegate/probe');
    req._testBody = { route: 'route-x', model: 'model-x' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls, [{ route: 'route-x', model: 'model-x' }]);
    assert.equal(res.body.generation_succeeded, true);
  });

  test('worker-resume keeps final_result text behind include_report=1', async () => {
    const fakeDelegate = { getWorkerStatus: () => ({ status: 'exited', report_present: false, report_source: 'final_result', report_text: 'finished work', final_result: 'finished work', generation: 2 }) };
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async () => ({}), getSession: () => null, delegateWorker: fakeDelegate,
      oauthProxySupervisor: {}, dbModule: {}, fs: { promises: { readFile: async () => { throw new Error('no file expected'); } } },
    });
    const hiddenText = fakeReqRes('GET', '/api/sessions/worker-1/worker-status');
    await dispatchApi(hiddenText.req, hiddenText.res, hiddenText.url);
    assert.equal('report_text' in hiddenText.res.body, false);
    assert.equal('final_result' in hiddenText.res.body, false);
    const includedText = fakeReqRes('GET', '/api/sessions/worker-1/worker-status?include_report=1');
    await dispatchApi(includedText.req, includedText.res, includedText.url);
    assert.equal(includedText.res.body.report_source, 'final_result');
    assert.equal(includedText.res.body.report_text, 'finished work');
    assert.equal(includedText.res.body.final_result, 'finished work');
  });

  test('worker-status persists agent consumption only when the live observer reports a turn', async () => {
    const marked = [];
    let consumed = false;
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async () => ({}), getSession: () => null,
      delegateWorker: { getWorkerStatus: () => ({ status: 'working', agent_consumed: consumed }), markAgentConsumed: (id) => marked.push(id) },
      oauthProxySupervisor: {}, dbModule: {},
    });
    const beforeTurn = fakeReqRes('GET', '/api/sessions/worker-1/worker-status');
    await dispatchApi(beforeTurn.req, beforeTurn.res, beforeTurn.url);
    assert.deepEqual(marked, []);
    consumed = true;
    const afterTurn = fakeReqRes('GET', '/api/sessions/worker-1/worker-status');
    await dispatchApi(afterTurn.req, afterTurn.res, afterTurn.url);
    assert.deepEqual(marked, ['worker-1']);
  });

  test('generic submit-prompt rejects a terminal worker before accepting an envelope', async () => {
    let submitted = 0;
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      delegateWorker,
      oauthProxySupervisor: {},
      dbModule: { getWorkerSession: () => ({ terminal_at: '2026-09-30T00:00:00.000Z', terminal_status: 'exited' }) },
      submitRootPromptHttp: async () => { submitted += 1; return { ok: true }; },
    });
    const { req, res, url } = fakeReqRes('POST', '/api/sessions/worker-1/submit-prompt');
    req._testBody = { text: 'continue', clientMessageId: 'mcp-client' };
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'worker_terminal');
    assert.equal(submitted, 0);
  });
});

test('worker quota restore query returns only each route\'s latest terminal row, including hidden workers', async () => {
  const db = require('../db');
  const tempDb = require('../tests/helpers/temp-db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-quota-query-'));
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    const insert = (id, route, terminalAt, failure, hiddenAt = '') => {
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: route, model: 'model-x', report_path: `/tmp/${id}.md` });
      db.updateWorkerSession(id, {
        terminal_at: terminalAt, terminal_status: failure ? 'failed' : 'exited',
        failure_json: failure ? JSON.stringify(failure) : '', hidden_at: hiddenAt,
      });
    };
    insert('worker-old-q', 'route-recovered', '2026-09-30T10:00:00.000Z', { class: 'quota', retry_after_ms: null });
    insert('worker-new-ok', 'route-recovered', '2026-09-30T11:00:00.000Z', null);
    insert('worker-hidden-q', 'route-unknown', '2026-09-30T11:30:00.000Z', { class: 'quota', retry_after_ms: null }, '2026-09-30T11:31:00.000Z');
    const rows = db.listLatestTerminalWorkerSessionsByRoute();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.route_alias).sort(), ['route-recovered', 'route-unknown']);
    assert.equal(rows.find((row) => row.route_alias === 'route-recovered').ctm_session_id, 'worker-new-ok');
    assert.equal(rows.find((row) => row.route_alias === 'route-unknown').ctm_session_id, 'worker-hidden-q');
    const index = db.getDomainDb('core').prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='worker_sessions_route_terminal'").get();
    assert.ok(index, 'route terminal lookup index is present');
  } finally {
    try { db.closeDb && db.closeDb(); } catch { /* best effort */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('worker-profiles: execution profile applied at launch', () => {
  let briefDir;
  let briefPath;
  let created;
  let minted;

  const PROFILE = (over = {}) => ({ max_turns: 90, max_provider_requests: 200, max_output_tokens_total: 300000, deadline_ms: 2400000, no_progress_terminal_turns: 50, source: 'calibrated', revision: 7, ...over });
  const providerRow = (execution_profiles) => ({
    id: 'prof-route', enabled: true, routable: true, base_url: 'https://prof.example/v1', upstream_apis: ['anthropic-messages', 'openai-responses'],
    execution_profiles, max_output_tokens_facts: { 'prof-model': 32768 },
  });

  function configure({ profiles, projectWorker } = {}) {
    delegateWorker.configure({
      getDataDir: () => os.tmpdir(),
      oauthProxyPort: () => 3459,
      findProjectConfig: () => (projectWorker ? { path: '/tmp/ctm-fake-project/.ctm.json', data: { worker: projectWorker } } : null),
      listProviders: async () => [providerRow(profiles)],
      oauthProxySupervisor: { isRunning: () => true, start: () => ({ ok: true, running: true }), waitForHealth: async () => true, pushRoutesNow: async () => {}, probeRoute: async () => ({ reachable: true }), mintWorkerToken: async (opts) => { minted.push(opts); return 'ctmw_' + 'a'.repeat(32); }, revokeWorkerToken: async () => {}, extendWorkerToken: async () => {} },
      createSession: async (msg) => { created.push(msg); return { id: msg.id }; },
      // Caller door: the live lead every post() below delegates from.
      getSession: (id) => (id === 'lead-ctm-id' ? { id: 'lead-ctm-id', cwd: briefDir } : null),
      dbModule: { getAgentSessionByCtmId: () => null, getWorkerSession: () => null },
    });
  }

  async function post(body) {
    const { req, res, url } = bearerReqRes('POST', '/api/sessions/delegate');
    req._testBody = { brief_path: briefPath, cwd: briefDir, route: 'prof-route', model: 'prof-model', worker_profile: 'implementation', parent_agent_session_id: 'lead-ctm-id', ...body };
    await dispatchApi(req, res, url);
    return res;
  }

  test.before(() => {
    briefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-exec-profile-brief-'));
    briefPath = path.join(briefDir, 'brief.md');
    fs.writeFileSync(briefPath, '# Brief\n\n## Files owned\n\n- `src/example.js`\n');
  });

  test.beforeEach(() => {
    workerAdmission._reset();
    created = [];
    minted = [];
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      delegateWorker,
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: {},
    });
  });

  test.afterEach(() => { workerAdmission._reset(); });

  test('a feed profile with no request field sets --max-turns and the 201 body carries execution_profile', async () => {
    configure({ profiles: { 'prof-model': { 'claude-code': PROFILE() } } });
    const res = await post({});
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    const args = created[0].args;
    assert.equal(args[args.indexOf('--max-turns') + 1], '1600', 'proxied claude: --max-turns = maxProviderRequests 200 x lease ceiling 8');
    const ep = res.body.execution_profile;
    assert.deepEqual(ep.values, { maxTurns: 90, maxProviderRequests: 200, maxOutputTokensTotal: 300000, deadlineMs: 2400000, noProgressTerminalTurns: 50 });
    assert.equal(ep.sources.maxTurns, 'profile');
    assert.deepEqual(ep.profile, { source: 'calibrated', revision: 7 });
    assert.equal(ep.turnEnforcement, 'proxy');
    assert.deepEqual(ep.lease, { current: 1, ceiling: 8 });
    assert.equal(ep.maxOutputTokensFact, 32768);
    const recipe = JSON.parse(created[0].workerRow.launch_json);
    assert.equal(recipe.maxTurns, 1600);
    assert.deepEqual(recipe.executionProfile.lease, { current: 1, ceiling: 8 });
    assert.equal(recipe.requestPolicy.revision, 'exec-profile-v1');
    assert.equal(recipe.requestPolicy.maxProviderRequests, 200);
    assert.deepEqual(recipe.executionProfile.sources, ep.sources);
  });

  test('request beats profile; project config beats baseline but loses to the profile', async () => {
    configure({ profiles: { 'prof-model': { 'claude-code': PROFILE() } }, projectWorker: { maxTurns: 45 } });
    let res = await post({ max_turns: 30 });
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    assert.equal(res.body.execution_profile.values.maxTurns, 30);
    assert.equal(res.body.execution_profile.sources.maxTurns, 'request');
    res = await post({});
    assert.equal(res.body.execution_profile.values.maxTurns, 90);
    assert.equal(res.body.execution_profile.sources.maxTurns, 'profile');
    configure({ profiles: {}, projectWorker: { maxTurns: 45, deadlineMs: 600000 } });
    res = await post({});
    assert.equal(res.body.execution_profile.values.maxTurns, 45);
    assert.equal(res.body.execution_profile.sources.maxTurns, 'project');
    assert.equal(res.body.execution_profile.sources.deadlineMs, 'project');
    assert.equal(res.body.execution_profile.sources.maxOutputTokensTotal, 'baseline');
    assert.equal(res.body.execution_profile.profile, null);
  });

  test('.ctm.json worker.maxConcurrentPerRoute is reported once as ignored, never when absent', async () => {
    const realWarn = console.warn;
    const warns = [];
    console.warn = (...args) => { warns.push(args.join(' ')); };
    try {
      delegateWorker._resetIgnoredConfigWarningsForTest();
      configure({ profiles: {}, projectWorker: { maxConcurrentPerRoute: 1 } });
      assert.equal((await post({})).statusCode, 201);
      assert.equal((await post({})).statusCode, 201);
      assert.equal(warns.filter((w) => w.includes('maxConcurrentPerRoute is ignored')).length, 1);
      warns.length = 0;
      delegateWorker._resetIgnoredConfigWarningsForTest();
      configure({ profiles: {}, projectWorker: { maxTurns: 45 } });
      assert.equal((await post({})).statusCode, 201);
      assert.equal(warns.filter((w) => w.includes('maxConcurrentPerRoute')).length, 0);
    } finally {
      console.warn = realWarn;
    }
  });

  test('a codex launch has no --max-turns; provider requests are not clamped to maxTurns and enforcement is the proxy', async () => {
    configure({ profiles: { 'prof-model': { 'codex-cli': PROFILE({ max_turns: 70 }) } } });
    const res = await post({ agent: 'codex', harness: 'codex-cli' });
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    assert.ok(!created[0].args.includes('--max-turns'));
    assert.equal(res.body.execution_profile.turnEnforcement, 'proxy');
    assert.equal(res.body.execution_profile.values.maxTurns, 70);
    assert.equal(res.body.execution_profile.values.maxProviderRequests, 200);
    assert.equal(minted[0].policy.maxProviderRequests, 200);
    configure({ profiles: {} });
    const baseline = await post({ agent: 'codex', harness: 'codex-cli' });
    assert.equal(baseline.body.execution_profile.values.maxProviderRequests, 128, 'the baseline is no longer clamped to maxTurns 60');
  });

  test('API max_turns 90 on a proxied delegate also sets requestPolicy.maxProviderRequests 90 (source request); a codex delegate gets the same with no clamp', async () => {
    configure({ profiles: { 'prof-model': { 'claude-code': PROFILE(), 'codex-cli': PROFILE() } } });
    let res = await post({ max_turns: 90 });
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    assert.equal(res.body.execution_profile.values.maxProviderRequests, 90);
    assert.equal(res.body.execution_profile.sources.maxProviderRequests, 'request');
    const recipe = JSON.parse(created.at(-1).workerRow.launch_json);
    assert.equal(recipe.requestPolicy.maxProviderRequests, 90);
    assert.equal(recipe.maxTurns, 720);
    assert.equal(minted.at(-1).policy.maxProviderRequests, 90);
    res = await post({ agent: 'codex', harness: 'codex-cli', max_turns: 150 });
    assert.equal(res.body.execution_profile.values.maxProviderRequests, 150, 'a request above the baseline turns is not clamped');
  });

  test('a delegate on the built-in anthropic-oauth route is proxyless: --max-turns is the stored maxTurns and no lease is recorded', async () => {
    configure({ profiles: {} });
    const res = await post({ route: 'anthropic-oauth', model: 'claude-sonnet-5', max_turns: 70 });
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    const args = created.at(-1).args;
    assert.equal(args[args.indexOf('--max-turns') + 1], '70');
    assert.equal(res.body.execution_profile.turnEnforcement, 'cli');
    assert.equal(res.body.execution_profile.lease, undefined);
  });

  test('max_turns 0, a string, or a profile max_turns of -1 -> 400 execution_profile_invalid, no session, no token', async () => {
    configure({ profiles: { 'prof-model': { 'claude-code': PROFILE({ max_turns: -1 }) } } });
    let res = await post({ max_turns: 0 });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'execution_profile_invalid');
    assert.match(res.body.detail, /maxTurns invalid at request/);
    res = await post({ max_turns: '60' });
    assert.equal(res.body.error, 'execution_profile_invalid');
    res = await post({});
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'execution_profile_invalid');
    assert.match(res.body.detail, /maxTurns invalid at profile/);
    assert.equal(created.length, 0);
    assert.equal(minted.length, 0);
    assert.equal(workerAdmission.snapshot()['prof-route']?.refusals ?? 0, 0);
  });
});

describe('worker-profiles: brief preflight refuses before any worker exists', () => {
  let cwdDir;
  let created;
  let minted;

  function configure() {
    delegateWorker.configure({
      getDataDir: () => os.tmpdir(),
      oauthProxyPort: () => 3459,
      findProjectConfig: () => null,
      listProviders: async () => [{ id: 'prof-route', enabled: true, routable: true, base_url: 'https://prof.example/v1', upstream_apis: ['anthropic-messages', 'openai-responses'], max_output_tokens_facts: { 'prof-model': 32768 } }],
      oauthProxySupervisor: { isRunning: () => true, start: () => ({ ok: true, running: true }), waitForHealth: async () => true, pushRoutesNow: async () => {}, probeRoute: async () => ({ reachable: true }), mintWorkerToken: async (opts) => { minted.push(opts); return 'ctmw_' + 'a'.repeat(32); }, revokeWorkerToken: async () => {}, extendWorkerToken: async () => {} },
      createSession: async (msg) => { created.push(msg); return { id: msg.id }; },
      // Caller door: the live lead every post() below delegates from.
      getSession: (id) => (id === 'lead-ctm-id' ? { id: 'lead-ctm-id', cwd: cwdDir } : null),
      dbModule: { getAgentSessionByCtmId: () => null, getWorkerSession: () => null },
    });
  }

  async function post(briefText) {
    const briefPath = path.join(cwdDir, 'brief.md');
    fs.writeFileSync(briefPath, briefText);
    const { req, res, url } = bearerReqRes('POST', '/api/sessions/delegate');
    req._testBody = { brief_path: briefPath, cwd: cwdDir, route: 'prof-route', model: 'prof-model', worker_profile: 'implementation', parent_agent_session_id: 'lead-ctm-id' };
    await dispatchApi(req, res, url);
    return res;
  }

  test.before(() => { cwdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-brief-preflight-')); });
  test.after(() => { fs.rmSync(cwdDir, { recursive: true, force: true }); });
  test.beforeEach(() => {
    workerAdmission._reset();
    created = [];
    minted = [];
    configure();
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      delegateWorker,
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: {},
    });
  });
  test.afterEach(() => { workerAdmission._reset(); });

  const BRIEF = '# Brief\n\n## Files owned\n\n- `src/example.js`\n\n```\nnode bin/run-test-suite.js tests/host-adoption.test.js\n```\n';

  test('a missing test file is a 400 brief_references_missing_paths with missing[], no token, no session', async () => {
    fs.mkdirSync(path.join(cwdDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(cwdDir, 'bin', 'run-test-suite.js'), '');
    const res = await post(BRIEF);
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.equal(res.body.error, 'brief_references_missing_paths');
    assert.deepEqual(res.body.missing, ['tests/host-adoption.test.js']);
    assert.equal(minted.length, 0);
    assert.equal(created.length, 0);
  });

  test('the same brief with the file present launches', async () => {
    fs.mkdirSync(path.join(cwdDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(cwdDir, 'tests', 'host-adoption.test.js'), '');
    const res = await post(BRIEF);
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    assert.equal(created.length, 1);
  });

  test('an unknown placeholder is a 400 brief_placeholder_unknown; {{report_path}} alone is fine', async () => {
    const bad = await post('# Brief\nWrite to {{report_dir}}/x\n');
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.body.error, 'brief_placeholder_unknown');
    assert.deepEqual(bad.body.placeholders, ['report_dir']);
    assert.equal(minted.length, 0);
    const ok = await post('# Brief\n\n## Files owned\n\n- `src/example.js`\n\n## Report path\n`{{report_path}}`\n');
    assert.equal(ok.statusCode, 201, JSON.stringify(ok.body));
  });
});

// ?wait_ms parks on the worker-change registry and answers with woke_on / waited_ms.
function waitRoute(statusSeq) {
  const reads = [];
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; if (res.finish) res.finish(); },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: {
      getWorkerStatus: () => { reads.push(1); return { ...statusSeq[Math.min(reads.length - 1, statusSeq.length - 1)] }; },
      // The single-id wait resolves lead_agent_session_id through the same resolver.
      resolveParentCtmSessionId: (deps, input) => (input === 'lead-thread'
        ? { parent_ctm_session_id: 'lead-live', parent_resolution: 'live' }
        : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
      markAcknowledged: () => {}, markConsumed: () => {}, markAgentConsumed: () => {},
    },
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
  });
  return reads;
}
function waitReqRes(query, { headers = null } = {}) {
  // The wait (wait_ms present) is one of the four bearer-gated routes; the
  // no-bearer/wrong-bearer refusals pass explicit headers, everything else sends the
  // runtime bearer.
  const made = fakeReqRes('GET', `/api/sessions/ctm-wait/worker-status?${query}`, { headers: headers || { ...bearerHeaders } });
  const handlers = {};
  made.res.on = (event, fn) => { handlers[event] = fn; };
  made.res.writableEnded = false;
  made.handlers = handlers;
  return made;
}

test('worker-status wait_ms: invalid values are 400 wait_ms_invalid', async () => {
  waitRoute([{ status: 'working', generation: 1 }]);
  for (const bad of ['abc', '-5', '1.5', '']) {
    const { req, res, url } = waitReqRes(`wait_ms=${bad}`);
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'wait_ms_invalid');
  }
});

test('worker-status wait_ms: an already-terminal worker answers immediately with woke_on terminal', async () => {
  waitRoute([{ status: 'failed', generation: 1 }]);
  const { req, res, url } = waitReqRes('wait_ms=60000');
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.woke_on, 'terminal');
  assert.equal(res.body.waited_ms, 0);
});

test('worker-status wait_ms: a pending request wakes on a terminal publish, then on a generation bump', async () => {
  const obs = require('../lib/session-create/worker-observability');
  const id = 'ctm-wait';
  const publisher = obs.createWorkerObservability({
    getDeps: () => ({ dbModule: { getWorkerSession: () => ({ generation: 1 }) }, getSession: () => null }),
    readWorkerRuntime: () => ({}), getBaseStatus: () => ({}),
  }).publishWorkerEvent;
  waitRoute([{ status: 'working', generation: 1 }, { status: 'failed', generation: 1 }]);
  let pending = waitReqRes('wait_ms=540000');
  let done = dispatchApi(pending.req, pending.res, pending.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(obs.waiterCount(), 1);
  publisher(id, 'terminal', { at_ms: 1 });
  await done;
  assert.equal(pending.res.body.woke_on, 'terminal');
  assert.equal(pending.res.body.status, 'failed');
  assert.equal(obs.waiterCount(), 0);

  waitRoute([{ status: 'working', generation: 1 }, { status: 'working', generation: 2 }]);
  pending = waitReqRes('wait_ms=540000');
  done = dispatchApi(pending.req, pending.res, pending.url);
  await new Promise((r) => setImmediate(r));
  obs.notifyWorkerGeneration(id, 2);
  await done;
  assert.equal(pending.res.body.woke_on, 'generation');
  assert.equal(pending.res.body.generation, 2);
});

test('worker-status wait_ms: a client disconnect releases the waiter and sends nothing', async () => {
  const obs = require('../lib/session-create/worker-observability');
  waitRoute([{ status: 'working', generation: 1 }]);
  const pending = waitReqRes('wait_ms=540000');
  const done = dispatchApi(pending.req, pending.res, pending.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(obs.waiterCount(), 1);
  pending.handlers.close();
  await done;
  assert.equal(obs.waiterCount(), 0);
  assert.equal(pending.res.statusCode, null);
});

test('worker-status wait_ms: a terminal published while the first status read is pending answers at once', async () => {
  const obs = require('../lib/session-create/worker-observability');
  const id = 'ctm-wait';
  const publisher = obs.createWorkerObservability({
    getDeps: () => ({ dbModule: { getWorkerSession: () => ({ generation: 1 }) }, getSession: () => null }),
    readWorkerRuntime: () => ({}), getBaseStatus: () => ({}),
  }).publishWorkerEvent;
  let reads = 0;
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: {
      // The first read is the slow one (proxy budget + git capture): the worker's terminal
      // event lands while it is pending, and the read itself still resolves 'working'.
      getWorkerStatus: async () => {
        reads += 1;
        if (reads === 1) {
          await new Promise((r) => setImmediate(r));
          publisher(id, 'terminal', { at_ms: 2 });
          return { status: 'working', generation: 1 };
        }
        return { status: 'failed', generation: 1 };
      },
      markAcknowledged: () => {}, markConsumed: () => {}, markAgentConsumed: () => {},
    },
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
  });
  const pending = waitReqRes('wait_ms=540000');
  const done = dispatchApi(pending.req, pending.res, pending.url);
  try {
    for (let i = 0; i < 20 && pending.res.statusCode === null; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(pending.res.statusCode, 200, 'answered without waiting for the 540 s timer');
    assert.equal(pending.res.body.woke_on, 'terminal');
    assert.equal(pending.res.body.status, 'failed');
    assert.equal(obs.waiterCount(), 0);
  } finally {
    if (pending.res.statusCode === null && pending.handlers.close) pending.handlers.close();
    await done;
  }
});

test('worker-status wait_ms: a client gone during the first read releases the waiter and sends nothing', async () => {
  const obs = require('../lib/session-create/worker-observability');
  let releaseRead;
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: {
      getWorkerStatus: () => new Promise((r) => { releaseRead = () => r({ status: 'working', generation: 1 }); }),
      markAcknowledged: () => {}, markConsumed: () => {}, markAgentConsumed: () => {},
    },
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
  });
  const pending = waitReqRes('wait_ms=540000');
  const done = dispatchApi(pending.req, pending.res, pending.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof pending.handlers.close, 'function', 'the close listener is attached before the first read settles');
  pending.handlers.close();
  releaseRead();
  await done;
  assert.equal(obs.waiterCount(), 0);
  assert.equal(pending.res.statusCode, null);
});

// ---------------------------------------------------------------------------------------------
// (lead-aware wait): GET /api/sessions/workers/wait?lead_agent_session_id= --
// the whole-set wait over every live worker of one lead, plus the single-id wait's new
// lead_agent_session_id param (wakes on that lead's humanSubmit). Same tier note as above:
// added here, not as a new file.
// ---------------------------------------------------------------------------------------------
const { humanInputEvents, emitHumanSubmit } = require('../lib/session-create/human-input-events');

function wholeSetFixture({ rows, statusFor, acknowledged = () => {} } = {}) {
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: (id) => (id === 'lead-live' ? { id, _workerGeneration: 1 } : null),
    delegateWorker: {
      getWorkerStatus: (id) => statusFor(id),
      resolveParentCtmSessionId: (deps, input) => input === 'unresolvable'
        ? { parent_ctm_session_id: '', parent_resolution: 'unresolved' }
        : { parent_ctm_session_id: input === 'lead-thread' ? 'lead-live' : input, parent_resolution: 'live' },
      // The real markAcknowledged stamps acknowledged_at on the row (idempotent); the fixture
      // mirrors that so the "second wait does not repeat the worker" assertion is meaningful.
      markAcknowledged: (id) => {
        const row = rows.find((r) => r.ctm_session_id === id);
        if (row && !row.acknowledged_at) row.acknowledged_at = new Date().toISOString();
        acknowledged(id);
      },
      markConsumed: (id) => {
        const row = rows.find((r) => r.ctm_session_id === id);
        if (row && !row.consumed_at) row.consumed_at = new Date().toISOString();
      },
      markAgentConsumed: () => {},
    },
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {
      getDomainDb: () => { throw new Error('unused: owner lookup must not run for a live lead'); },
      listWorkerSessionsByParent: (leadId) => rows.filter((r) => r.parent_ctm_session_id === leadId && r.hidden_at === ''),
    },
  });
}

function wholeSetReqRes(query, { headers = null } = {}) {
  // The whole-set wait is bearer-gated; explicit headers cover the 401 refusals.
  const made = fakeReqRes('GET', `/api/sessions/workers/wait?${query}`, { headers: headers || { ...bearerHeaders } });
  const handlers = {};
  made.res.on = (event, fn) => { handlers[event] = fn; };
  made.res.writableEnded = false;
  made.handlers = handlers;
  return made;
}

test('a whole-set wait with an unresolved lead returns 400 wait_scope_unresolved', async () => {
  wholeSetFixture({ rows: [], statusFor: () => ({ status: 'working', generation: 1 }) });
  const { req, res, url } = wholeSetReqRes('lead_agent_session_id=unresolvable&wait_ms=60000');
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: 'wait_scope_unresolved' });
});

test('a terminal-and-unacknowledged worker answers at once and is not returned twice (stamped on delivery)', async () => {
  const stamped = [];
  const rows = [
    { ctm_session_id: 'w-running', parent_ctm_session_id: 'lead-live', hidden_at: '', terminal_at: '', generation: 1, terminal_status: '' },
    { ctm_session_id: 'w-done', parent_ctm_session_id: 'lead-live', hidden_at: '', terminal_at: '2026-10-10T01:00:00.000Z', terminal_status: 'failed', generation: 1 },
  ];
  wholeSetFixture({
    rows,
    statusFor: (id) => (id === 'w-done' ? { status: 'failed', generation: 1 } : { status: 'working', generation: 1 }),
    acknowledged: (id) => stamped.push(id),
  });
  const first = wholeSetReqRes('lead_agent_session_id=lead-live&wait_ms=60000');
  await dispatchApi(first.req, first.res, first.url);
  assert.equal(first.res.statusCode, 200, JSON.stringify(first.res.body));
  assert.equal(first.res.body.woke_on, 'terminal');
  assert.equal(first.res.body.worker.ctm_session_id, 'w-done');
  assert.deepEqual(first.res.body.workers.map((w) => w.ctm_session_id).sort(), ['w-done', 'w-running']);
  assert.deepEqual(stamped, ['w-done'], 'delivery stamps acknowledged_at exactly as the single-id read does');

  // The stamped worker is consumed: a second whole-set wait no longer returns it at once.
  const second = wholeSetReqRes('lead_agent_session_id=lead-live&wait_ms=540000');
  const done = dispatchApi(second.req, second.res, second.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(require('../lib/session-create/worker-observability').waiterCount(), 1, 'the second wait blocks instead of repeating the stamped worker');
  second.handlers.close();
  await done;
  assert.equal(second.res.statusCode, null, 'nothing was sent: no terminal mail remained');
});

test('with two running workers, terminating the second wakes the whole-set wait with that worker', async () => {
  const obs = require('../lib/session-create/worker-observability');
  const rows = [
    { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-live', hidden_at: '', terminal_at: '', generation: 1, terminal_status: '' },
    { ctm_session_id: 'w-2', parent_ctm_session_id: 'lead-live', hidden_at: '', terminal_at: '', generation: 1, terminal_status: '' },
  ];
  wholeSetFixture({ rows, statusFor: () => ({ status: 'working', generation: 1 }) });
  const pending = wholeSetReqRes('lead_agent_session_id=lead-live&wait_ms=540000');
  const done = dispatchApi(pending.req, pending.res, pending.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(obs.waiterCount(), 1);
  obs.notifyWorkerGeneration('w-1', 1); // same generation: must not wake
  await new Promise((r) => setImmediate(r));
  assert.equal(obs.waiterCount(), 1, 'the waiter survives a same-generation notice');
  // The real wake path is the terminal publish (worker-observability wakes registered waiters).
  const publish = obs.createWorkerObservability({
    getDeps: () => ({ dbModule: { getWorkerSession: (id) => rows.find((r) => r.ctm_session_id === id) || { generation: 1 } }, getSession: () => null }),
    readWorkerRuntime: () => ({}), getBaseStatus: () => ({}),
  }).publishWorkerEvent;
  publish('w-2', 'terminal', { at_ms: 5 });
  await done;
  assert.equal(pending.res.statusCode, 200, JSON.stringify(pending.res.body));
  assert.equal(pending.res.body.woke_on, 'terminal');
  assert.equal(pending.res.body.worker.ctm_session_id, 'w-2');
  assert.equal(obs.waiterCount(), 0);
});

// Live finding: `rows` was read BEFORE the wait parked, so a worker whose DB row
// went terminal DURING the wait (markWorkerTerminal's stamp landed, then the terminal publish
// fired the wake) was still summarized as `working` in the answer's workers[]. The summary
// must re-read the set after the wake so the lead sees the post-wait truth.
test('a worker that goes terminal DURING the wait is summarized with its terminal status, not working', async () => {
  const obs = require('../lib/session-create/worker-observability');
  // db rows: unlike wholeSetFixture, listWorkerSessionsByParent returns a FRESH copy per
  // call (what the real DB does), so the pre-wait `rows` the handler captured cannot see a
  // mid-wait stamp -- exactly the stale view the fix re-reads away.
  const dbRows = new Map([
    ['w-1', { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-live', hidden_at: '', terminal_at: '', generation: 1, terminal_status: '' }],
    ['w-2', { ctm_session_id: 'w-2', parent_ctm_session_id: 'lead-live', hidden_at: '', terminal_at: '', generation: 1, terminal_status: '' }],
  ]);
  const listByParent = (leadId) => Array.from(dbRows.values())
    .filter((r) => r.parent_ctm_session_id === leadId && r.hidden_at === '')
    .map((r) => ({ ...r }));
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: (id) => (id === 'lead-live' ? { id, _workerGeneration: 1 } : null),
    delegateWorker: {
      getWorkerStatus: (id) => ({ status: dbRows.get(id).terminal_status || 'working', generation: 1 }),
      resolveParentCtmSessionId: (deps, input) => ({ parent_ctm_session_id: input, parent_resolution: 'live' }),
      markAcknowledged: (id) => { const r = dbRows.get(id); if (r && !r.acknowledged_at) r.acknowledged_at = new Date().toISOString(); },
      markConsumed: (id) => { const r = dbRows.get(id); if (r && !r.consumed_at) r.consumed_at = new Date().toISOString(); },
      markAgentConsumed: () => {},
    },
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: { listWorkerSessionsByParent: listByParent },
  });
  const pending = wholeSetReqRes('lead_agent_session_id=lead-live&wait_ms=540000');
  const done = dispatchApi(pending.req, pending.res, pending.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(obs.waiterCount(), 1, 'the wait parked on both running workers');
  // The stamp lands mid-wait (exactly what markWorkerTerminal does), THEN the terminal
  // publish fires the wake -- the same order the fixed retry path produces.
  Object.assign(dbRows.get('w-2'), { terminal_at: '2026-10-10T13:20:44.235Z', terminal_status: 'report_ready' });
  const publish = obs.createWorkerObservability({
    getDeps: () => ({ dbModule: { getWorkerSession: (id) => ({ ...dbRows.get(id) }) }, getSession: () => null }),
    readWorkerRuntime: () => ({}), getBaseStatus: () => ({}),
  }).publishWorkerEvent;
  publish('w-2', 'terminal', { at_ms: 5 });
  await done;
  assert.equal(pending.res.statusCode, 200, JSON.stringify(pending.res.body));
  assert.equal(pending.res.body.woke_on, 'terminal');
  assert.equal(pending.res.body.worker.ctm_session_id, 'w-2');
  assert.equal(pending.res.body.worker.status, 'report_ready');
  const w2 = pending.res.body.workers.find((w) => w.ctm_session_id === 'w-2');
  assert.ok(w2, 'the woken worker is in the workers[] summary');
  assert.equal(w2.status, 'report_ready', 'the summary re-read the row: the mid-wait terminal status, never working');
  assert.equal(w2.terminal, true);
  const w1 = pending.res.body.workers.find((w) => w.ctm_session_id === 'w-1');
  assert.equal(w1.status, 'working', 'the still-running worker is unchanged');
  assert.equal(w1.terminal, false);
  assert.equal(obs.waiterCount(), 0);
});

test('raw humanSubmit on the lead wakes a whole-set wait and a single-id wait with lead_agent_session_id', async () => {
  const obs = require('../lib/session-create/worker-observability');
  const rows = [
    { ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-live', hidden_at: '', terminal_at: '', generation: 1, terminal_status: '' },
  ];
  wholeSetFixture({ rows, statusFor: () => ({ status: 'working', generation: 1 }) });
  const pending = wholeSetReqRes('lead_agent_session_id=lead-thread&wait_ms=540000');
  const done = dispatchApi(pending.req, pending.res, pending.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(obs.waiterCount(), 1);
  emitHumanSubmit('lead-live');
  await done;
  assert.equal(pending.res.statusCode, 200, JSON.stringify(pending.res.body));
  assert.equal(pending.res.body.woke_on, 'user_input');
  assert.equal('worker' in pending.res.body, false, 'a non-terminal wake carries no nested worker payload');
  assert.equal(obs.waiterCount(), 0);
  assert.equal(humanInputEvents.listenerCount('humanSubmit'), 0);

  // The single-id wait with lead_agent_session_id also wakes on user_input.
  waitRoute([{ status: 'working', generation: 1 }]);
  const single = waitReqRes('wait_ms=540000&lead_agent_session_id=lead-thread');
  const singleDone = dispatchApi(single.req, single.res, single.url);
  await new Promise((r) => setImmediate(r));
  emitHumanSubmit('lead-live');
  await singleDone;
  assert.equal(single.res.statusCode, 200, JSON.stringify(single.res.body));
  assert.equal(single.res.body.woke_on, 'user_input');
  assert.equal(obs.waiterCount(), 0);
  assert.equal(humanInputEvents.listenerCount('humanSubmit'), 0);
});

test('without lead_agent_session_id the single-id wait keeps today\'s no-lead wake contract (no user_input wake)', async () => {
  const obs = require('../lib/session-create/worker-observability');
  waitRoute([{ status: 'working', generation: 1 }]);
  const pending = waitReqRes('wait_ms=540000');
  const done = dispatchApi(pending.req, pending.res, pending.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(obs.waiterCount(), 1);
  emitHumanSubmit('lead-live');
  await new Promise((r) => setImmediate(r));
  assert.equal(obs.waiterCount(), 1, 'a user submit does not wake a wait without the lead param');
  pending.handlers.close();
  await done;
  assert.equal(pending.res.statusCode, null);
});

// ---------------------------------------------------------------------------------------------
// Every non-terminal wait
// answer carries `lead_next_step` naming the worker that is still live, so a lead can never read
// a live-worker wake, decide it is "waiting for its report" and end its turn with no wait in
// flight (one observed incident: 636 minutes idle).
// ---------------------------------------------------------------------------------------------
const liveWorkerNextStep = (id, status) => `Worker ${id} is still ${status}. Call memda_worker_wait again to keep waiting -- ending your turn with no wait in flight leaves you idle until your user types -- or memda_stop_worker if you no longer need it.`;

test('a single-id advisory wake with a live worker carries lead_next_step; an already-terminal worker carries null', async () => {
  const obs = require('../lib/session-create/worker-observability');
  // The waiter is armed while the worker is still working; the advisory notice wakes it.
  waitRoute([{ status: 'working', generation: 1 }]);
  const advisory = waitReqRes('wait_ms=540000');
  const done = dispatchApi(advisory.req, advisory.res, advisory.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(obs.waiterCount(), 1);
  obs.notifyWorkerAdvisory('ctm-wait');
  await done;
  assert.equal(advisory.res.statusCode, 200, JSON.stringify(advisory.res.body));
  assert.equal(advisory.res.body.woke_on, 'advisory');
  assert.equal(advisory.res.body.lead_next_step, liveWorkerNextStep('ctm-wait', 'working'));

  // A terminal first read answers at once and leaves nothing live to wait on.
  waitRoute([{ status: 'report_ready', generation: 1 }]);
  const terminal = waitReqRes('wait_ms=60000');
  await dispatchApi(terminal.req, terminal.res, terminal.url);
  assert.equal(terminal.res.body.woke_on, 'terminal');
  assert.equal(terminal.res.body.lead_next_step, null);
});

test('a single-id timeout wake with the worker still live carries lead_next_step', async () => {
  waitRoute([{ status: 'working', generation: 1 }]);
  const pending = waitReqRes('wait_ms=1000');
  await dispatchApi(pending.req, pending.res, pending.url);
  assert.equal(pending.res.statusCode, 200, JSON.stringify(pending.res.body));
  assert.equal(pending.res.body.woke_on, 'timeout');
  assert.equal(pending.res.body.lead_next_step, liveWorkerNextStep('ctm-wait', 'working'));
});

test('a whole-set wake with a live worker names it; a set whose workers are all terminal carries null', async () => {
  // user_input wake: the woken worker is null, so the still-live summary row is named instead.
  wholeSetFixture({
    rows: [{ ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-live', hidden_at: '', terminal_at: '', generation: 1, terminal_status: '' }],
    statusFor: () => ({ status: 'working', generation: 1 }),
  });
  const typed = wholeSetReqRes('lead_agent_session_id=lead-live&wait_ms=540000');
  const done = dispatchApi(typed.req, typed.res, typed.url);
  await new Promise((r) => setImmediate(r));
  emitHumanSubmit('lead-live');
  await done;
  assert.equal(typed.res.statusCode, 200, JSON.stringify(typed.res.body));
  assert.equal(typed.res.body.woke_on, 'user_input');
  assert.equal('worker' in typed.res.body, false, 'nobody woke, so no nested payload (the live row is in workers[])');
  assert.equal(typed.res.body.lead_next_step, liveWorkerNextStep('w-1', 'working'));

  // A generation wake while the worker is still live: the WOKEN worker names itself. The first
  // read pins the waiter's known generation (1), so the bump must be a DIFFERENT one to wake it.
  const wholeSetObs = require('../lib/session-create/worker-observability');
  let bumpReads = 0;
  wholeSetFixture({
    rows: [{ ctm_session_id: 'w-2', parent_ctm_session_id: 'lead-live', hidden_at: '', terminal_at: '', generation: 1, terminal_status: '' }],
    statusFor: () => { bumpReads += 1; return { status: 'working', generation: bumpReads === 1 ? 1 : 2 }; },
  });
  const bumped = wholeSetReqRes('lead_agent_session_id=lead-live&wait_ms=540000');
  const bumpDone = dispatchApi(bumped.req, bumped.res, bumped.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(wholeSetObs.waiterCount(), 1);
  wholeSetObs.notifyWorkerGeneration('w-2', 2);
  await bumpDone;
  assert.equal(bumped.res.statusCode, 200, JSON.stringify(bumped.res.body));
  assert.equal(bumped.res.body.woke_on, 'generation');
  assert.equal(bumped.res.body.lead_next_step, liveWorkerNextStep('w-2', 'working'));

  // Every worker of the set is terminal: nothing is left to wait on. (Own id: the delivery marked lead-live/w-done.)
  wholeSetFixture({
    rows: [{ ctm_session_id: 'w-all-terminal', parent_ctm_session_id: 'lead-live', hidden_at: '', terminal_at: '2026-10-10T01:00:00.000Z', terminal_status: 'failed', generation: 1 }],
    statusFor: () => ({ status: 'failed', generation: 1 }),
  });
  const allTerminal = wholeSetReqRes('lead_agent_session_id=lead-live&wait_ms=60000');
  await dispatchApi(allTerminal.req, allTerminal.res, allTerminal.url);
  assert.equal(allTerminal.res.body.woke_on, 'terminal');
  assert.equal(allTerminal.res.body.lead_next_step, null);
});

// ---------------------------------------------------------------------------------------------
// A report written
// while the worker's process is still alive (`report_provisional:true`) is NOT terminal. Both
// wait routes park on it and the worker's real exit wakes them through the existing terminal
// receipt; a non-final wake names the provisional status in lead_next_step.
// ---------------------------------------------------------------------------------------------
const PROVISIONAL_STATUS = { status: 'report_ready', report_provisional: true, exitCode: null, generation: 1 };

test('a single-id wait whose first read is a provisional report parks; the real exit wakes it terminal', async () => {
  const obs = require('../lib/session-create/worker-observability');
  waitRoute([PROVISIONAL_STATUS]);
  const pending = waitReqRes('wait_ms=540000');
  const done = dispatchApi(pending.req, pending.res, pending.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(obs.waiterCount(), 1, 'a provisional report_ready must not answer the wait');
  assert.equal(pending.res.statusCode, null, 'nothing was sent from the first read');
  // The real exit: markWorkerTerminal publishes through this same path (_wakeWaiters kind
  // 'terminal'), and the provisional worker's process is gone by then.
  const publish = obs.createWorkerObservability({
    getDeps: () => ({ dbModule: { getWorkerSession: () => ({ generation: 1 }) }, getSession: () => null }),
    readWorkerRuntime: () => ({}), getBaseStatus: () => ({}),
  }).publishWorkerEvent;
  publish('ctm-wait', 'terminal', { at_ms: 5 });
  await done;
  assert.equal(pending.res.statusCode, 200, JSON.stringify(pending.res.body));
  assert.equal(pending.res.body.woke_on, 'terminal');
  assert.equal(obs.waiterCount(), 0);
});

test('a whole-set wait whose first read is provisional parks and summarizes the row non-terminal', async () => {
  const obs = require('../lib/session-create/worker-observability');
  wholeSetFixture({
    rows: [{ ctm_session_id: 'w-1', parent_ctm_session_id: 'lead-live', hidden_at: '', terminal_at: '', generation: 1, terminal_status: '' }],
    statusFor: () => ({ ...PROVISIONAL_STATUS }),
  });
  const pending = wholeSetReqRes('lead_agent_session_id=lead-live&wait_ms=540000');
  const done = dispatchApi(pending.req, pending.res, pending.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(obs.waiterCount(), 1, 'a provisional report_ready must not answer the whole-set wait');
  assert.equal(pending.res.statusCode, null, 'nothing was sent from the first read');
  // The lead's own user types: the waiter answers on a NON-terminal wake and still lists the
  // provisional row as live -- never as terminal mail.
  emitHumanSubmit('lead-live');
  await done;
  assert.equal(pending.res.statusCode, 200, JSON.stringify(pending.res.body));
  assert.equal(pending.res.body.woke_on, 'user_input');
  assert.equal('worker' in pending.res.body, false, 'a non-terminal wake carries no nested worker payload');
  const row = (pending.res.body.workers || []).find((w) => w.ctm_session_id === 'w-1');
  assert.ok(row, 'the provisional worker is in the workers[] summary');
  assert.equal(row.terminal, false, 'a provisional report is not terminal mail');
  assert.equal(row.status, 'working');
  assert.equal(obs.waiterCount(), 0);
});

test('a single-id advisory wake on a provisional payload names the provisional status', async () => {
  const obs = require('../lib/session-create/worker-observability');
  waitRoute([PROVISIONAL_STATUS]);
  const pending = waitReqRes('wait_ms=540000');
  const done = dispatchApi(pending.req, pending.res, pending.url);
  await new Promise((r) => setImmediate(r));
  assert.equal(obs.waiterCount(), 1);
  obs.notifyWorkerAdvisory('ctm-wait');
  await done;
  assert.equal(pending.res.statusCode, 200, JSON.stringify(pending.res.body));
  assert.equal(pending.res.body.woke_on, 'advisory');
  assert.equal(pending.res.body.lead_next_step, liveWorkerNextStep('ctm-wait', 'report_ready (provisional: its process is still running)'));
  assert.equal(obs.waiterCount(), 0);
});

// ---------------------------------------------------------------------------------------------
// Lead-model switch routes: the thin lib/api/sessions.js wrappers around
// lib/lead-model-switch.js (state machine unit-tested in tests/claude-model-truth.test.js).
// Added here, not as a new file: the tiers are at their file-count ceilings.
// ---------------------------------------------------------------------------------------------
test('lead-model routes: POST/GET/DELETE /api/sessions/:id/lead-model map the service results to the documented codes and bodies', async () => {
  const { createLeadModelSwitch } = require('../lib/lead-model-switch');
  const API_OWNER = { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'r', processGeneration: 0 };
  const apiClaim = async ({ transitionId, sessionId, source }) => {
    const sourceGeneration = Number(source.processGeneration || 0);
    return { ok: true, transition: { transitionId, revision: 0, state: 'queued',
      sourceGeneration, targetGeneration: sourceGeneration + 1,
      sourceRecipeId: `${transitionId}:source`, sourceRecipe: { id: `${transitionId}:source` },
      targetRecipeId: `${transitionId}:target`, targetRecipe: { id: `${transitionId}:target` } } };
  };
  const svc = createLeadModelSwitch({
    getSessionInfo: (id) => (id === 's1' ? { type: 'pty', agent: 'claude', resumeId: 'r', live: true,
      launchEnvironment: { state: 'captured', values: {} } } : (id === 'sh' ? { type: 'pty', agent: null,
      launchEnvironment: { state: 'captured', values: {} } } : null)),
    captureActionContext: (id) => (id === 's1' ? { owner: API_OWNER, isCurrent: () => true } : null),
    readModelIntent: async () => ({ revision: 0, intent: null }),
    beginTransition: apiClaim,
    isIdle: async () => false, // a busy lead: the request is queued, never restarted
    park: async () => ({ ok: true }),
    restore: async () => true,
  });
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => { if (req._testBody === 'TOO_BIG') throw new Error('request_body_too_large'); return req._testBody || {}; },
    getSession: () => null,
    delegateWorker,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
    leadModelSwitch: svc,
  });
  const call = async (method, pathname, body) => {
    const { req, res, url } = fakeReqRes(method, pathname);
    req._testBody = body;
    const matched = await dispatchApi(req, res, url);
    return { matched, status: res.statusCode, body: res.body };
  };
  const good = { model_id: 'claude-sonnet-5-2', scope: 'session', client_request_id: 'c1',
    expected_owner: API_OWNER, expected_intent_revision: 0 };

  let r = await call('POST', '/api/sessions/s1/lead-model', good);
  assert.equal(r.matched, true);
  assert.equal(r.status, 200);
  assert.equal(r.body.request.state, 'queued');
  assert.equal(r.body.request.model_id, 'claude-sonnet-5-2');
  assert.equal(r.body.request.agent, 'claude');

  r = await call('GET', '/api/sessions/s1/lead-model/request');
  assert.equal(r.status, 200);
  assert.equal(r.body.request.state, 'queued');
  r = await call('GET', '/api/sessions/s2/lead-model/request');
  assert.deepEqual(r.body, { request: null });

  r = await call('DELETE', '/api/sessions/s1/lead-model/request');
  assert.equal(r.status, 200);
  assert.equal(r.body.request.state, 'cancelled');
  r = await call('DELETE', '/api/sessions/nope/lead-model/request');
  assert.equal(r.status, 404);

  r = await call('POST', '/api/sessions/sh/lead-model', good);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'lead_switch_unsupported');
  assert.equal(r.body.reason, 'shell');
  r = await call('POST', '/api/sessions/s1/lead-model', { ...good, model_id: 'gpt-5.6-terra' });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'lead_model_not_switchable');
  r = await call('POST', '/api/sessions/s1/lead-model', { ...good, scope: 'session+default' });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'lead_default_unsupported');
  assert.equal(r.body.agent, 'claude');
  r = await call('POST', '/api/sessions/s1/lead-model', 'TOO_BIG');
  assert.equal(r.status, 413);
  r = await call('POST', '/api/sessions/zzz/lead-model', good);
  assert.equal(r.status, 404);
});

test('native switch-time selection fails only a conflicting request after relaunch', async () => {
  const { createLeadModelSwitch } = require('../lib/lead-model-switch');
  let now = 100;
  const NATIVE_OWNER = { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'r', processGeneration: 0 };
  const svc = createLeadModelSwitch({
    getSessionInfo: () => ({ type: 'pty', agent: 'claude', resumeId: 'r', live: false,
      launchEnvironment: { state: 'captured', values: {} } }),
    captureActionContext: () => ({ owner: NATIVE_OWNER, isCurrent: () => true }),
    readModelIntent: async () => ({ revision: 0, intent: null }),
    beginTransition: async ({ transitionId, source }) => {
      const sourceGeneration = Number(source.processGeneration || 0);
      return { ok: true, transition: { transitionId, revision: 0, state: 'queued',
        sourceGeneration, targetGeneration: sourceGeneration + 1,
        sourceRecipeId: `${transitionId}:source`, sourceRecipe: { id: `${transitionId}:source` },
        targetRecipeId: `${transitionId}:target`, targetRecipe: { id: `${transitionId}:target` } } };
    },
    isIdle: async () => true, park: async () => true, restore: async () => true, now: () => now,
  });
  await svc.request('s1', { model_id: 'claude-opus-4-8', scope: 'session', client_request_id: 'c1',
    expected_owner: NATIVE_OWNER, expected_intent_revision: 0 });
  await svc.settled('s1');
  assert.equal(svc.get('s1').state, 'awaiting_turn');
  assert.equal(svc.observeSelection('s1', { value: 'claude-sonnet-4-7', source: 'hook:PostModelSwitch', observedAtMs: 100 }).ignored, 'not_after_relaunch');
  assert.equal(svc.observeSelection('s1', { value: 'claude-opus-4-8', source: 'hook:SessionStart', observedAtMs: 101 }).ignored, 'not_a_native_selection');
  assert.equal(svc.observeSelection('s1', { value: 'claude-opus-4-8', source: 'hook:PostModelSwitch', observedAtMs: 101 }).settled, false);
  assert.equal(svc.get('s1').state, 'awaiting_turn', 'a matching native choice still needs turn evidence');
  const conflict = svc.observeSelection('s1', { value: 'claude-sonnet-4-7', source: 'hook:PostModelSwitch', observedAtMs: 102 });
  assert.deepEqual(conflict, { settled: true, state: 'failed' });
  assert.equal(svc.get('s1').reason, 'native_selection_changed');
});

// GET /api/sessions/:id/lead-model/options: the thin wrapper around
// leadModelSwitch.options (lib/lead-model-options.js, unit-tested in tests/claude-model-truth.test.js).
test('lead-model options route: maps the service answer to its status and body, and a throw to 500', async () => {
  const seen = [];
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker,
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {},
    leadModelSwitch: {
      options: async (id) => {
        seen.push(id);
        if (id === 'boom') throw new Error('catalog exploded');
        if (id === 'sh') return { status: 409, body: { ok: false, code: 'lead_switch_unsupported', reason: 'shell' } };
        return { status: 200, body: { ok: true, agent: 'claude', rows: [{ value: 'sonnet', label: 'Sonnet', kind: 'alias' }], not_switchable_count: 4 } };
      },
    },
  });
  const call = async (method, pathname) => {
    const { req, res, url } = fakeReqRes(method, pathname);
    const matched = await dispatchApi(req, res, url);
    return { matched, status: res.statusCode, body: res.body };
  };
  let r = await call('GET', '/api/sessions/s%201/lead-model/options');
  assert.equal(r.matched, true);
  assert.equal(r.status, 200);
  assert.equal(r.body.rows[0].value, 'sonnet');
  assert.equal(r.body.not_switchable_count, 4);
  assert.equal(seen[0], 's 1', 'the session id is URL-decoded');
  r = await call('GET', '/api/sessions/sh/lead-model/options');
  assert.equal(r.status, 409);
  assert.equal(r.body.reason, 'shell');
  r = await call('GET', '/api/sessions/boom/lead-model/options');
  assert.equal(r.status, 500);
  assert.equal(r.body.code, 'lead_model_options_failed');
  assert.match(r.body.message, /catalog exploded/);
});

// ---------------------------------------------------------------------------------------------
// The conditional Apply preconditions:
// the HTTP half of the precondition contract. These cases drive the REAL registered route IN
// PROCESS (dispatchApi, not a network server) with the REAL createLeadModelSwitch, so the
// status/code mapping, the strict body admission and the zero-side-effect guarantees are proved
// against the actual handler rather than a stubbed service.
// ---------------------------------------------------------------------------------------------
describe('lead-model switch route: conditional Apply preconditions', () => {
  const { createLeadModelSwitch } = require('../lib/lead-model-switch');
  const { EventEmitter } = require('node:events');
  const vmModule = require('node:vm');
  const OWNER = { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'resume-1', processGeneration: 0 };
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const INFO = { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: 'resume-1', live: true,
    launchEnvironment: { state: 'captured', values: {} } };
  // The durable intent DTO grammar: exactly nine keys, revision >= 1; revision 0 carries intent NULL.
  const INTENT = (revision = 2) => ({
    revision, selection: 'claude-sonnet-5-2', selectionKind: 'concrete', routeId: null, effort: null,
    authority: 'ctm-action', evidenceId: `transition:req-${revision}:${'b'.repeat(64)}`,
    userActionId: '5e55d470-5e55-4058-8b92-27d0461b057a', changedAtMs: 1_700_000_000_000 + revision,
  });

  // The PRODUCTION body reader, extracted from server.js the same way the real server wires it: a
  // stubbed throw could not prove the 4 KiB admission bound actually holds.
  let cachedBodyReader = null;
  function realJsonBodyReader() {
    if (cachedBodyReader) return cachedBodyReader;
    const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    const bodyReaderSource = extractFunctionSource(serverSource, 'readJsonRequestBody', { kind: 'function' }).text;
    const context = { Buffer, JSON, Promise };
    vmModule.createContext(context);
    vmModule.runInContext(`${bodyReaderSource}\nthis.readJsonRequestBody = readJsonRequestBody;`, context);
    cachedBodyReader = context.readJsonRequestBody;
    return cachedBodyReader;
  }

  function conditionalController({ captureOwner = OWNER, isCurrent = () => true, revision = 0, intent = null } = {}) {
    const calls = { prepares: 0, begins: 0, journal: [], park: 0, restore: 0, broadcasts: 0 };
    const svc = createLeadModelSwitch({
      getSessionInfo: (id) => (id === 's1' ? { ...INFO } : null),
      isIdle: async () => false,
      park: async () => { calls.park += 1; return { ok: true }; },
      restore: async () => { calls.restore += 1; return true; },
      prepareTargetPlan: async ({ sessionId, source }) => {
        calls.prepares += 1;
        const generation = Number(source.processGeneration || 0) + 1;
        return { ok: true, generation, launchPlan: { sessionId, generation, agentType: source.agent,
          args: ['--resume', source.providerThreadId],
          resume: { sessionId: source.providerThreadId, providerResumeId: source.providerThreadId } } };
      },
      captureActionContext: () => ({ owner: captureOwner, isCurrent }),
      readModelIntent: async () => ({ revision, intent: revision === 0 ? null : (intent || INTENT(revision)) }),
      beginTransition: async (input) => { calls.begins += 1; return { ok: true, transition: {
        transitionId: input.transitionId, revision: 0, state: 'queued', sourceGeneration: 0, targetGeneration: 1 } }; },
      advanceTransition: async (input) => { calls.journal.push(input.state); return { changed: true, transition: { revision: input.expectedRevision + 1 } }; },
      broadcast: () => { calls.broadcasts += 1; },
    });
    return { svc, calls };
  }

  function configureRoute(deps) {
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: deps.readJsonRequestBody || (async (req) => req._testBody || {}),
      getSession: () => null,
      delegateWorker,
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: {},
      leadModelSwitch: deps.leadModelSwitch,
    });
  }

  // A real streamed POST through the registered route: `payload` is delivered as one data chunk.
  async function postRaw(payload) {
    const req = new EventEmitter();
    req.method = 'POST';
    req.headers = {};
    req.ctmAuth = { ok: true };
    const res = {
      statusCode: null, body: null,
      writeHead(code) { this.statusCode = code; },
      end(text) { this.body = text ? JSON.parse(text) : null; },
    };
    const url = new URL('http://127.0.0.1/api/sessions/s1/lead-model');
    setImmediate(() => { req.emit('data', Buffer.from(payload)); req.emit('end'); });
    const matched = await dispatchApi(req, res, url);
    return { matched, status: res.statusCode, body: res.body };
  }

  const VALID_BODY = JSON.stringify({ model_id: 'claude-sonnet-5-2', scope: 'session', client_request_id: 'c1',
    expected_owner: OWNER, expected_intent_revision: 0 });
  const padTo = (bytes) => VALID_BODY + ' '.repeat(bytes - Buffer.byteLength(VALID_BODY));

  test('the 4 KiB admission bound is exact: 4096 bytes reach the controller, 4097 refuse 413 with no side effects', async () => {
    const h = conditionalController();
    configureRoute({ leadModelSwitch: h.svc, readJsonRequestBody: realJsonBodyReader() });
    const atLimit = padTo(4096);
    assert.equal(Buffer.byteLength(atLimit), 4096, 'fixture: the admitted body is exactly 4 KiB');
    const admitted = await postRaw(atLimit);
    assert.equal(admitted.matched, true);
    assert.equal(admitted.status, 200, JSON.stringify(admitted.body));
    assert.match(admitted.body.request.id, UUID_RE, 'the accepted request id is a canonical server UUID');
    assert.equal(h.calls.prepares, 1, 'the admitted body reached the real controller');
    assert.equal(h.calls.begins, 1);
    const journalAfterAdmit = [...h.calls.journal];
    const overLimit = padTo(4097);
    assert.equal(Buffer.byteLength(overLimit), 4097, 'fixture: the refused body is one byte over the bound');
    const refused = await postRaw(overLimit);
    assert.equal(refused.status, 413, JSON.stringify(refused.body));
    assert.equal(refused.body.ok, false);
    assert.equal(h.calls.prepares, 1, 'the oversized body never reached the controller');
    assert.equal(h.calls.begins, 1);
    assert.deepEqual(h.calls.journal, journalAfterAdmit, 'the oversized body journaled nothing');
  });

  test('array, primitive, boolean and null bodies are refused 400 model_preconditions_invalid instead of coerced to {}', async () => {
    for (const payload of ['[]', '["claude-sonnet-5-2"]', '"claude-sonnet-5-2"', '42', 'true', 'null']) {
      const h = conditionalController();
      configureRoute({ leadModelSwitch: h.svc, readJsonRequestBody: realJsonBodyReader() });
      const res = await postRaw(payload);
      assert.equal(res.matched, true, payload);
      assert.equal(res.status, 400, payload);
      assert.equal(res.body.ok, false, payload);
      assert.equal(res.body.code, 'model_preconditions_invalid', payload);
      assert.equal(h.calls.prepares, 0, `${payload}: no target preparation`);
      assert.equal(h.calls.begins, 0, `${payload}: no journal claim`);
      assert.deepEqual(h.calls.journal, [], payload);
      assert.equal(h.calls.broadcasts, 0, `${payload}: nothing is emitted publicly`);
    }
  });

  test('owner and intent conflicts are forwarded as their typed 409 codes with no private context on the body', async () => {
    const cases = [
      { name: 'owner drift', controller: conditionalController({ captureOwner: { ...OWNER, processGeneration: 1 } }),
        body: { ...JSON.parse(VALID_BODY) }, code: 'model_owner_changed' },
      { name: 'intent drift', controller: conditionalController({ revision: 9 }),
        body: { ...JSON.parse(VALID_BODY), expected_intent_revision: 1 }, code: 'model_revision_changed' },
      { name: 'unknown owner', controller: conditionalController({ captureOwner: null }),
        body: { ...JSON.parse(VALID_BODY) }, code: 'owner_not_ready' },
    ];
    for (const c of cases) {
      configureRoute({ leadModelSwitch: c.controller.svc });
      const { req, res, url } = fakeReqRes('POST', '/api/sessions/s1/lead-model');
      req._testBody = c.body;
      const matched = await dispatchApi(req, res, url);
      assert.equal(matched, true, c.name);
      assert.equal(res.statusCode, 409, `${c.name}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.ok, false, c.name);
      assert.equal(res.body.code, c.code, c.name);
      assert.equal(Object.hasOwn(res.body, 'status'), false, `${c.name}: the transport status is not echoed into the body`);
      for (const field of ['sourceInfo', 'approval', 'capture', 'launchEnvironment', 'launchContext', 'env']) {
        assert.equal(Object.hasOwn(res.body, field), false, `${c.name}: ${field} must not be spread onto the refusal`);
      }
      assert.equal(c.controller.calls.prepares, 0, `${c.name}: no target preparation`);
      assert.equal(c.controller.calls.begins, 0, `${c.name}: no journal claim`);
      assert.equal(c.controller.calls.park, 0, `${c.name}: nothing was parked`);
      assert.equal(c.controller.calls.broadcasts, 0, `${c.name}: nothing is emitted publicly`);
    }
  });

  test('the options route forwards a model_options_superseded conflict verbatim', async () => {
    configureRoute({
      leadModelSwitch: {
        options: async () => ({ status: 409, body: { ok: false, code: 'model_options_superseded',
          message: 'The session changed while its options were read. Refresh the picker.' } }),
      },
    });
    const { req, res, url } = fakeReqRes('GET', '/api/sessions/s1/lead-model/options');
    const matched = await dispatchApi(req, res, url);
    assert.equal(matched, true);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, 'model_options_superseded');
    assert.match(res.body.message, /Refresh the picker/);
  });
});

describe('POST /api/sessions/workers/retire', () => {
  function setup({ rows = {}, live = [], bodyReader } = {}) {
    const calls = [];
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: bodyReader || (async (req) => req._testBody || {}),
      getSession: () => null,
      delegateWorker: { retireWorkerLater: (id, opts) => { calls.push({ id, opts }); } },
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: {
        getWorkerSession: (id) => rows[id] || null,
        listLiveWorkerSessions: () => live,
      },
    });
    return calls;
  }
  const post = async (body) => {
    const { req, res, url } = fakeReqRes('POST', '/api/sessions/workers/retire');
    req._testBody = body;
    const matched = await dispatchApi(req, res, url);
    return { matched, status: res.statusCode, body: res.body };
  };

  test('a finished worker is retired now with reason user', async () => {
    const calls = setup({ rows: { w1: { ctm_session_id: 'w1', terminal_at: 'x', hidden_at: '' } } });
    const before = Date.now();
    const r = await post({ ids: ['w1'] });
    const after = Date.now();
    assert.equal(r.matched, true);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { retired: ['w1'], refused: [] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.reason, 'user');
    const hideAt = calls[0].opts.hideAtMs;
    assert.ok(hideAt >= before && hideAt <= after, 'hideAtMs is the call time');
  });

  test('a live worker is refused and never retired', async () => {
    const calls = setup({ rows: { w1: { terminal_at: '', hidden_at: '' } } });
    const r = await post({ ids: ['w1'] });
    assert.deepEqual(r.body.refused, [{ id: 'w1', reason: 'live' }]);
    assert.deepEqual(r.body.retired, []);
    assert.equal(calls.length, 0);
  });

  test('not_worker, already_hidden, mixed buckets, duplicates collapse', async () => {
    const calls = setup({ rows: {
      h: { terminal_at: 'x', hidden_at: 'y' },
      f: { terminal_at: 'x', hidden_at: '' },
      l: { terminal_at: '', hidden_at: '' },
    } });
    const r = await post({ ids: ['nope', ' h ', 'f', 'f', 'l', '', 'nope'] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.retired, ['f']);
    assert.deepEqual(r.body.refused, [
      { id: 'nope', reason: 'not_worker' },
      { id: 'h', reason: 'already_hidden' },
      { id: 'l', reason: 'live' },
    ]);
    assert.equal(calls.length, 1);
  });

  test('lead hides its terminal children only; a worker id as lead retires 0', async () => {
    const mk = (id, terminal, hidden = '') => ({ ctm_session_id: id, parent_ctm_session_id: 'L', terminal_at: terminal, hidden_at: hidden });
    const calls = setup({ rows: { W: { ctm_session_id: 'W' } }, live: [mk('a', 'x'), mk('b', 'x'), mk('c', 'x'), mk('d', '')] });
    let r = await post({ lead: 'L' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.lead, { id: 'L', retired: 3 });
    assert.equal(calls.length, 3);
    assert.ok(calls.every((c) => c.opts.reason === 'lead-close'));
    r = await post({ lead: 'W' });
    assert.deepEqual(r.body.lead, { id: 'W', retired: 0 });
    assert.equal(calls.length, 3);
  });

  test('validation errors', async () => {
    setup();
    let r = await post({});
    assert.equal(r.status, 400);
    assert.equal(r.body.reason, 'ids_or_lead_required');
    r = await post({ ids: 'x' });
    assert.equal(r.body.reason, 'ids_or_lead_required');
    r = await post({ ids: Array.from({ length: 201 }, (_, i) => `i${i}`) });
    assert.equal(r.status, 400);
    assert.equal(r.body.reason, 'too_many_ids');
    setup({ bodyReader: async () => { throw new Error('bad json'); } });
    r = await post({ ids: ['a'] });
    assert.equal(r.status, 400);
    assert.equal(r.body.reason, 'invalid_json');
  });
});

// ---- worker-admission-no-cap: GET /api/sessions/workers/wait?route= ----
describe('worker-admission-no-cap: route wait on workers/wait', () => {
  const routeAdmission = require('../lib/worker-admission');
  const routeObs = require('../lib/session-create/worker-observability');
  const { emitHumanSubmit: submitHuman } = require('../lib/session-create/human-input-events');
  const setup = () => wholeSetFixture({ rows: [], statusFor: () => ({ status: 'working', generation: 1 }) });
  const settle = () => new Promise((r) => setImmediate(r));
  test.afterEach(() => { routeAdmission._reset(); routeObs._resetRouteSubscriptionsForTest(); });

  test('an unheld route answers at once with route_clear and admission null', async () => {
    setup();
    const q = wholeSetReqRes('lead_agent_session_id=lead-live&route=A&wait_ms=5000');
    await dispatchApi(q.req, q.res, q.url);
    assert.equal(q.res.statusCode, 200, JSON.stringify(q.res.body));
    assert.equal(q.res.body.woke_on, 'route_clear');
    assert.equal(q.res.body.route, 'A');
    assert.equal(q.res.body.admission, null);
    // A route hold covers no worker -- nothing live to wait on.
    assert.equal(q.res.body.lead_next_step, null);
  });

  test('a quota-held route parks, wakes route_clear on onUpstreamReady, and answers with the snapshot row', async () => {
    setup();
    routeAdmission.onWorkerEnd('A', { class: 'quota' });
    const q = wholeSetReqRes('lead_agent_session_id=lead-live&route=A&wait_ms=540000');
    const done = dispatchApi(q.req, q.res, q.url);
    await settle();
    assert.equal(routeObs.waiterCount(), 1);
    routeAdmission.onUpstreamReady('A');
    await done;
    assert.equal(q.res.statusCode, 200);
    assert.equal(q.res.body.woke_on, 'route_clear');
    assert.equal(q.res.body.admission.reason, null);
    assert.equal(routeObs.waiterCount(), 0);
  });

  test('the lead typing wakes a route wait with user_input; a closed client releases the waiter', async () => {
    setup();
    routeAdmission.onWorkerEnd('A', { class: 'quota' });
    const typed = wholeSetReqRes('lead_agent_session_id=lead-live&route=A&wait_ms=540000');
    const d1 = dispatchApi(typed.req, typed.res, typed.url);
    await settle();
    submitHuman('lead-live');
    await d1;
    assert.equal(typed.res.body.woke_on, 'user_input');
    assert.equal(typed.res.body.admission.quota_held, true);
    const gone = wholeSetReqRes('lead_agent_session_id=lead-live&route=A&wait_ms=540000');
    const d2 = dispatchApi(gone.req, gone.res, gone.url);
    await settle();
    assert.equal(routeObs.waiterCount(), 1);
    gone.handlers.close();
    await d2;
    assert.equal(routeObs.waiterCount(), 0);
    assert.equal(gone.res.statusCode, null, 'nothing was sent to a closed client');
  });

  test('a malformed route is a 400 route_invalid', async () => {
    setup();
    for (const bad of ['..%2Fx', 'a%20b', 'x'.repeat(121)]) {
      const q = wholeSetReqRes(`lead_agent_session_id=lead-live&route=${bad}`);
      await dispatchApi(q.req, q.res, q.url);
      assert.equal(q.res.statusCode, 400, bad);
      assert.deepEqual(q.res.body, { error: 'route_invalid' });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Route-level coverage for the read-only native-subagent review reader:
//
//   GET /api/sessions/:leadId/native-subagents/:encodedKey/messages?cursor=<opaque>
//
// These exercise the ACTUAL router registration inside lib/api/sessions.js's register() (the route
// is reachable only through lib/api-router.js, never the legacy chain -- the same parity rule the
// file header documents) and the request lifecycle the new lib/api/native-subagent-review.js owns.
// Until that registration + leaf land these are RED evidence, not a green run.

const { EventEmitter } = require('node:events');
const { waitFor } = require('../../../tools/wait-for');

// A real EventEmitter-backed request/response pair: the lifecycle contract (req 'aborted', res
// 'close', listener removal in finally, res.writeHead headers) is only observable with a real
// emitter, which the plain-object fakeReqRes above cannot express.
function readerReqRes(method, pathname, { headers = {} } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers;

  const res = new EventEmitter();
  res.statusCode = null;
  res.headers = null;
  res.body = null;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = (code, headerMap) => { res.statusCode = code; res.headers = headerMap || null; };
  res.setHeader = (name, value) => { res.headers = { ...(res.headers || {}), [name]: value }; };
  res.end = (text) => {
    res.writableEnded = true;
    if (typeof text !== 'string' || !text) { res.body = null; return; }
    try { res.body = JSON.parse(text); } catch { res.body = text; }
  };
  return { req, res, url: new URL(`http://127.0.0.1${pathname}`) };
}

const REVIEW_KEY = 'claude:agent-review';
const REVIEW_PATH = `/api/sessions/${encodeURIComponent('lead-review')}/native-subagents/${encodeURIComponent(REVIEW_KEY)}/messages`;

// A closed, server-internal review target, exactly what runtime.resolveReviewTarget returns after
// authority resolution. The reader must never accept these values from the client.
function reviewTarget(overrides = {}) {
  return {
    leadId: 'lead-review',
    providerRoot: 'root-review',
    key: REVIEW_KEY,
    provider: 'claude',
    transcriptPath: '/private/provider/agent-review.jsonl',
    item: { id: 'agent-review', provider: 'claude', kind: 'general-purpose', label: 'Review Child', status: 'running' },
    ...overrides,
  };
}

// A ready page in the shape the leaf/pool return. `messages` carries a routing marker so a
// stale/incorrect body is detectable.
function reviewPage(overrides = {}) {
  return {
    version: 1,
    readOnly: true,
    child: { leadId: 'lead-review', key: REVIEW_KEY, id: 'agent-review', provider: 'claude', label: 'Review Child', model: '', status: 'running' },
    state: 'ready',
    messages: [{ id: 'm1', role: 'assistant', text: 'REVIEW-PAGE-MARKER', timestamp: null, metadata: {} }],
    nextCursor: null,
    range: { startByte: 0, endByte: 64, snapshotBytes: 64 },
    coverage: { rawFragments: 0, malformedRecords: 0, atSnapshotEnd: true },
    ...overrides,
  };
}

// Configures sessionsApi with a runtime stub whose resolveReviewTarget is driven by `current`
// (read live, so a test can change authority mid-flight), plus a pooled-op spy.
function configureReviewReader({ current = () => reviewTarget(), pool = null, leadLive = true } = {}) {
  const calls = { resolve: 0, clear: 0, pool: [] };
  const runtime = {
    resolveReviewTarget(leadId, key) {
      calls.resolve += 1;
      return current(leadId, key);
    },
    async clear() { calls.clear += 1; return { clearedAtMs: 123 }; },
  };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: (id) => (leadLive && id === 'lead-review' ? { id } : null),
    nativeSubagentRuntime: () => runtime,
    nativeReviewCursorSecret: Buffer.alloc(32, 9).toString('hex'),
    _runReadPoolOp: (op, payload, options) => {
      calls.pool.push({ op, payload, options });
      return pool ? pool(op, payload, options) : Promise.resolve(reviewPage());
    },
    dbModule: { getDbPath: () => '/tmp/ctm-review-test.db' },
    delegateWorker: {},
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
  });
  return calls;
}

test('GET native-subagents/messages resolves the target through the injected runtime and serves a read-only page', async () => {
  const calls = configureReviewReader();
  const { req, res, url } = readerReqRes('GET', REVIEW_PATH);

  const matched = await dispatchApi(req, res, url);
  assert.equal(matched, true, 'the native review route is registered in lib/api/sessions.js');
  assert.equal(res.statusCode, 200, `expected 200, got ${res.statusCode} ${JSON.stringify(res.body)}`);
  assert.equal(res.body.readOnly, true);
  assert.equal(res.body.child.key, REVIEW_KEY);
  assert.equal(res.body.child.provider, 'claude');
  assert.equal(res.body.state, 'ready');
  assert.ok(Array.isArray(res.body.messages) && res.body.messages[0].text === 'REVIEW-PAGE-MARKER');
  // The wiring defect this task closes: sessions.js must DESTRUCTURE/store nativeSubagentRuntime,
  // not only receive it -- otherwise the getter is never consulted and no page can be produced.
  assert.ok(calls.resolve >= 1, 'sessions.js consulted the injected nativeSubagentRuntime getter');
  // The read pool ran the review op with the resolved target, and only that.
  assert.equal(calls.pool.length, 1);
  assert.equal(calls.pool[0].op, 'readNativeSubagentReview');
  assert.equal(calls.pool[0].payload.target.key, REVIEW_KEY);
  // No client-supplied path/provider/secret is echoed back to the browser.
  assert.equal(JSON.stringify(res.body).includes('/private/provider/'), false, 'no private source path in the response');
});

test('an unknown child key is a 404 that never reaches the read pool', async () => {
  const calls = configureReviewReader({ current: () => null });
  const { req, res, url } = readerReqRes('GET', REVIEW_PATH);

  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 404, JSON.stringify(res.body));
  assert.equal(res.body.error, 'child_not_found');
  assert.equal(calls.pool.length, 0, 'no pool op runs once authority says there is no such child');
  assert.ok(calls.resolve >= 1, 'the runtime is still consulted before refusing');
});

test('a missing live lead is refused before runtime or pool access', async () => {
  const calls = configureReviewReader({ leadLive: false });
  const { req, res, url } = readerReqRes('GET', REVIEW_PATH);
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.code, 'child_not_found');
  assert.equal(calls.resolve, 0);
  assert.equal(calls.pool.length, 0);
});

test('a client-supplied path/provider override is a 400 invalid_request, never honored', async () => {
  const calls = configureReviewReader();
  for (const bad of ['?path=/etc/passwd', '?provider=codex', '?key=codex:other', '?secret=abc']) {
    const { req, res, url } = readerReqRes('GET', REVIEW_PATH + bad);
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 400, `${bad} -> ${res.statusCode} ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error, 'invalid_request');
  }
  assert.equal(calls.pool.length, 0, 'a rejected query never queues pool work');
});

test('an undecodable key is a 400 invalid_request decoded exactly once', async () => {
  const calls = configureReviewReader();
  const { req, res, url } = readerReqRes('GET', `/api/sessions/lead-review/native-subagents/%E0%A4%A/messages`);
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'invalid_request');
  assert.equal(calls.pool.length, 0);
});

test('an over-long cursor is refused before any pool work', async () => {
  const calls = configureReviewReader();
  const { req, res, url } = readerReqRes('GET', `${REVIEW_PATH}?cursor=${'A'.repeat(5000)}`);
  await dispatchApi(req, res, url);
  assert.ok(res.statusCode === 400 || res.statusCode === 409, `over-long cursor refused, got ${res.statusCode}`);
  assert.equal(calls.pool.length, 0, 'the cursor length bound is checked before dispatch');
});

test('a provider-root change while the pool op is pending refuses the response (no stale page)', async () => {
  let release;
  let current = reviewTarget();
  const calls = configureReviewReader({
    current: () => current,
    pool: () => new Promise((resolve) => { release = () => resolve(reviewPage()); }),
  });
  const { req, res, url } = readerReqRes('GET', REVIEW_PATH);

  const done = dispatchApi(req, res, url);
  await waitFor(() => calls.pool.length === 1, { label: 'pool op dispatched' });
  // Authority moves under the handler: the captured root no longer resolves to this child.
  current = reviewTarget({ providerRoot: 'root-different' });
  release();
  await done;

  assert.notEqual(res.statusCode, 200, 'a page resolved under stale authority is never committed');
  assert.ok([404, 409].includes(res.statusCode), `refusal status, got ${res.statusCode} ${JSON.stringify(res.body)}`);
  assert.equal(res.body.messages, undefined, 'no stale messages leaked into the refusal body');
});

test('a transcript-path change while the pool op is pending refuses the stale page', async () => {
  let release;
  let current = reviewTarget();
  const calls = configureReviewReader({
    current: () => current,
    pool: () => new Promise((resolve) => { release = () => resolve(reviewPage()); }),
  });
  const { req, res, url } = readerReqRes('GET', REVIEW_PATH);
  const done = dispatchApi(req, res, url);
  await waitFor(() => calls.pool.length === 1, { label: 'pool op dispatched for path-change case' });
  current = reviewTarget({ transcriptPath: '/private/provider/replaced.jsonl' });
  release();
  await done;
  assert.notEqual(res.statusCode, 200);
  assert.equal(res.body.messages, undefined, 'no page from the old transcript path is returned');
});

test('native-subagent clear uses the configured current runtime getter', async () => {
  const calls = configureReviewReader();
  const { req, res, url } = readerReqRes('POST', '/api/sessions/lead-review/native-subagents/clear');
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true, clearedAtMs: 123 });
  assert.equal(calls.clear, 1);
});

test('a pool-disabled refusal maps to 503 review_unavailable with no-store', async () => {
  configureReviewReader({
    pool: () => Promise.reject(Object.assign(new Error('CTM read pool disabled'), { code: 'CTM_READ_POOL_DISABLED' })),
  });
  const { req, res, url } = readerReqRes('GET', REVIEW_PATH);
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 503, JSON.stringify(res.body));
  assert.equal(res.body.error, 'review_unavailable');
  assert.equal(String((res.headers || {})['Cache-Control'] || (res.headers || {})['cache-control'] || '').toLowerCase(), 'no-store');
});

test('a client disconnect aborts the in-flight pool op and removes its listeners', async () => {
  let observedSignal = null;
  configureReviewReader({
    pool: (op, payload, options) => new Promise((resolve, reject) => {
      observedSignal = options && options.signal;
      if (observedSignal && typeof observedSignal.addEventListener === 'function') {
        observedSignal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'CTM_READ_POOL_REQUEST_CANCELLED' })));
      }
      // Never resolves on its own: only the disconnect ends this request.
    }),
  });
  const { req, res, url } = readerReqRes('GET', REVIEW_PATH);

  const done = dispatchApi(req, res, url);
  await waitFor(() => observedSignal !== null, { label: 'pool op received an abort signal' });
  res.emit('close');
  await done;

  assert.equal(observedSignal.aborted, true, 'the disconnect aborted the signal handed to the pool');
  assert.equal(res.statusCode, null, 'a disconnected client is written nothing');
  assert.equal(res.writableEnded, false, 'no response body was ended after disconnect');
  assert.equal(req.listenerCount('aborted'), 0, 'the aborted listener is removed in finally');
  assert.equal(res.listenerCount('close'), 0, 'the close listener is removed in finally');
});

test('the absolute request deadline aborts the pool and answers 504 even if it ignores abort', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let observedSignal = null;
  configureReviewReader({
    pool: (_op, _payload, options) => {
      observedSignal = options.signal;
      assert.equal(options.timeoutMs, 5000, 'the pool receives the same five-second budget');
      return new Promise(() => {}); // Simulates a dependency that does not settle on abort.
    },
  });
  const { req, res, url } = readerReqRes('GET', REVIEW_PATH);
  const done = dispatchApi(req, res, url);
  await waitFor(() => observedSignal !== null, { label: 'pool op received deadline signal' });
  t.mock.timers.tick(5000);
  await done;

  assert.equal(res.statusCode, 504);
  assert.equal(res.body.code, 'review_timeout');
  assert.equal(observedSignal.aborted, true, 'deadline aborts the pool signal');
  assert.equal(req.listenerCount('aborted'), 0, 'the aborted listener is removed in finally');
  assert.equal(res.listenerCount('close'), 0, 'the close listener is removed in finally');
});

test('a 404 child_not_found carries Cache-Control: no-store', async () => {
  configureReviewReader({ current: () => null });
  const { req, res, url } = readerReqRes('GET', REVIEW_PATH);
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 404);
  const headers = res.headers || {};
  assert.equal(String(headers['Cache-Control'] || headers['cache-control'] || '').toLowerCase(), 'no-store');
});

// ---------------------------------------------------------------------------------------------
// The ROUTED WORKER
// route reached through lib/api/sessions.js's register() —
//
//   GET /api/sessions/:workerId/worker-transcript/messages?cursor=<opaque>
//
// The worker id is the ONLY client input: the provider and the transcript path are resolved
// server-side from worker_sessions + exactly one agent_sessions row. Unlike the native route there is
// no key segment (options.key === null — the target names its own key), no lead session lookup and no
// runtime WeakMap authority. Here the read pool is driven by the REAL reader over real temp files and
// a real sqlite handle, so the whole seam (resolver -> pool -> reader -> response) is exercised.

const Database = require('better-sqlite3');
const { readNativeSubagentReviewPage: realReadPage } = require('../lib/native-subagent-review-page');

const WORKER_TRANSCRIPT_PATH = (workerId) =>
  `/api/sessions/${encodeURIComponent(workerId)}/worker-transcript/messages`;

const WORKER_AGENT_SESSION_COLUMNS = 'agent_session_id, ctm_session_id, provider, parent_agent_session_id, '
  + 'thread_source, agent_nickname, agent_role, model, jsonl_path, modified_at';

// A worker-ownership fixture: worker_sessions + agent_sessions on ONE in-memory handle, shared by the
// route's resolver deps (main thread) and the reader's pool-side proof, exactly as production splits
// it across db.js and the routed read-only handle.
function makeWorkerRouteFixture({ workerId, provider, transcriptPath, agent = '' }) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT, agent TEXT, terminal_status TEXT)');
  db.exec(`CREATE TABLE agent_sessions (${WORKER_AGENT_SESSION_COLUMNS})`);
  db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, agent, terminal_status) VALUES (?, ?, ?, ?)')
    .run(workerId, 'lead-parent', agent || provider, 'exited');
  db.prepare(`INSERT INTO agent_sessions (${WORKER_AGENT_SESSION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(`${workerId}-thread`, workerId, provider, '', 'user', '', 'worker', 'deepseek-v4p1-flash', transcriptPath, '2026-10-17T01:00:00.000Z');
  return db;
}

// The route's pool seam: run the REAL reader on the worker thread's behalf, with the handle the
// routed read-only proxy would hand it.
function realPoolReader(db) {
  return (op, payload) => realReadPage(payload.target, {
    cursor: payload.cursor,
    cursorSecret: payload.cursorSecret,
    db,
  });
}

function configureWorkerRoute({ db, workerId, provider, transcriptPath, pool = null }) {
  const calls = { pool: [], resolved: 0 };
  sessionsApi.configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => req._testBody || {},
    getSession: () => null,
    nativeSubagentRuntime: () => null,
    nativeReviewCursorSecret: Buffer.alloc(32, 9).toString('hex'),
    _runReadPoolOp: (op, payload, options) => {
      calls.pool.push({ op, payload, options });
      if (pool) return pool(op, payload, options);
      return Promise.resolve(realPoolReader(db)(op, payload, options));
    },
    dbModule: {
      getDbPath: () => '/tmp/ctm-worker-review-test.db',
      getWorkerSession: (id) => db.prepare('SELECT * FROM worker_sessions WHERE ctm_session_id = ?')
        .get(String(id || '')) || null,
      listWorkerTranscriptRows: (id, workerProvider) => db.prepare(
        "SELECT agent_session_id, jsonl_path FROM agent_sessions WHERE ctm_session_id = ? AND provider = ? AND jsonl_path <> ''",
      ).all(String(id || ''), String(workerProvider || '')),
    },
    delegateWorker: {},
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
  });
  return calls;
}

const WORKER_REVIEW_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-review-'));
test.after(() => {
  fs.rmSync(WORKER_REVIEW_DIR, { recursive: true, force: true });
});

// Real codex_exec rollout lines (session_meta originator 'codex_exec', flat function_call /
// function_call_output rows linked by call_id, message rows).
function writeCodexWorkerRollout(filePath) {
  const lines = [
    { timestamp: '2026-10-17T01:00:00.000Z', type: 'session_meta', payload: { id: 'w-route-codex', originator: 'codex_exec', source: 'exec', cli_version: LATEST_QUALIFIED_CODEX_VERSION } },
    { timestamp: '2026-10-17T01:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'WORKER-ROUTE-PROMPT' }] } },
    {
      timestamp: '2026-10-17T01:00:02.000Z',
      type: 'response_item',
      payload: { type: 'function_call', name: 'read_file', arguments: JSON.stringify({ path: 'WORKER-ROUTE-CALL.md' }), call_id: 'call-route-1' },
    },
    { timestamp: '2026-10-17T01:00:03.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-route-1', output: 'WORKER-ROUTE-TOOL-RESULT' } },
    { timestamp: '2026-10-17T01:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'WORKER-ROUTE-ANSWER' }] } },
  ];
  fs.writeFileSync(filePath, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return lines;
}

test('GET worker-transcript/messages serves a worker page resolved from the worker id alone', async () => {
  const transcriptPath = path.join(WORKER_REVIEW_DIR, 'rollout-route-codex.jsonl');
  writeCodexWorkerRollout(transcriptPath);
  const db = makeWorkerRouteFixture({ workerId: 'w-route-codex', provider: 'codex', transcriptPath });
  const calls = configureWorkerRoute({ db, workerId: 'w-route-codex', provider: 'codex', transcriptPath });
  const { req, res, url } = readerReqRes('GET', WORKER_TRANSCRIPT_PATH('w-route-codex'));

  const matched = await dispatchApi(req, res, url);
  assert.equal(matched, true, 'the worker transcript route is registered in lib/api/sessions.js');
  assert.equal(res.statusCode, 200, `expected 200, got ${res.statusCode} ${JSON.stringify(res.body)}`);
  assert.equal(res.body.readOnly, true);
  assert.equal(res.body.child.key, 'codex:w-route-codex', 'the key is derived from the provider + worker id');
  assert.equal(res.body.child.id, 'w-route-codex');
  assert.equal(res.body.child.provider, 'codex');
  assert.equal(res.body.child.leadId, 'w-route-codex');
  assert.equal(res.body.state, 'ready');
  const kinds = (res.body.messages || []).map((m) => m.metadata && m.metadata.kind);
  assert.ok(kinds.includes('tool_call'), `tool_call rows are served (kinds: ${kinds.join(',')})`);
  assert.ok(kinds.includes('tool_result'), 'tool_result rows are served');
  // The pool ran the ONE review op with a worker-mode target carrying no client-supplied path.
  assert.equal(calls.pool.length, 1);
  assert.equal(calls.pool[0].op, 'readNativeSubagentReview');
  assert.equal(calls.pool[0].payload.target.mode, 'worker');
  assert.equal(calls.pool[0].payload.target.transcriptPath, transcriptPath);
  assert.equal(JSON.stringify(res.body).includes(WORKER_REVIEW_DIR), false, 'no private source path in the response');
  db.close();
});

test('an unknown worker id is a 404 child_not_found that never reaches the read pool', async () => {
  const transcriptPath = path.join(WORKER_REVIEW_DIR, 'rollout-route-unknown.jsonl');
  writeCodexWorkerRollout(transcriptPath);
  const db = makeWorkerRouteFixture({ workerId: 'w-route-known', provider: 'codex', transcriptPath });
  const calls = configureWorkerRoute({ db, workerId: 'w-route-unknown', provider: 'codex', transcriptPath });
  const { req, res, url } = readerReqRes('GET', WORKER_TRANSCRIPT_PATH('w-route-unknown'));

  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 404, JSON.stringify(res.body));
  assert.equal(res.body.code, 'child_not_found');
  assert.equal(calls.pool.length, 0, 'no pool op runs for a worker that does not resolve');
  assert.equal(JSON.stringify(res.body).includes(WORKER_REVIEW_DIR), false);
  db.close();
});

test('a jsonl_path that moves between resolution and read is a 404 child_not_found (no stale page)', async () => {
  const transcriptPath = path.join(WORKER_REVIEW_DIR, 'rollout-route-moved.jsonl');
  writeCodexWorkerRollout(transcriptPath);
  const db = makeWorkerRouteFixture({ workerId: 'w-route-moved', provider: 'codex', transcriptPath });
  const calls = configureWorkerRoute({
    db,
    workerId: 'w-route-moved',
    provider: 'codex',
    transcriptPath,
    // Authority moves AFTER the main-thread resolution and BEFORE the pool's ownership proof — the
    // same window the native route covers with its post-read re-resolution.
    pool: (op, payload) => {
      db.prepare('UPDATE agent_sessions SET jsonl_path = ? WHERE agent_session_id = ?')
        .run(path.join(WORKER_REVIEW_DIR, 'moved-away.jsonl'), 'w-route-moved-thread');
      return realPoolReader(db)(op, payload);
    },
  });
  const { req, res, url } = readerReqRes('GET', WORKER_TRANSCRIPT_PATH('w-route-moved'));
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 404, `expected a refusal, got ${res.statusCode} ${JSON.stringify(res.body)}`);
  assert.equal(res.body.code, 'child_not_found');
  assert.equal(res.body.messages, undefined, 'no stale page leaked into the refusal');
  assert.equal(calls.pool.length, 1, 'the pool ran and refused on its own ownership proof');
  db.close();
});

test('a missing transcript file is a 503 review_unavailable with the fixed source message', async () => {
  const missingPath = path.join(WORKER_REVIEW_DIR, 'never-written-route.jsonl');
  const db = makeWorkerRouteFixture({ workerId: 'w-route-missing', provider: 'codex', transcriptPath: missingPath });
  configureWorkerRoute({ db, workerId: 'w-route-missing', provider: 'codex', transcriptPath: missingPath });
  const { req, res, url } = readerReqRes('GET', WORKER_TRANSCRIPT_PATH('w-route-missing'));

  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 503, JSON.stringify(res.body));
  assert.equal(res.body.code, 'review_unavailable');
  assert.equal(res.body.messages, undefined);
  assert.equal(JSON.stringify(res.body).includes(missingPath), false, 'the missing path is not echoed');
  db.close();
});

test('a claude worker is served through the same route with claude: as its key', async () => {
  const transcriptPath = path.join(WORKER_REVIEW_DIR, 'w-route-claude.jsonl');
  fs.writeFileSync(transcriptPath, `${[
    { type: 'user', message: { role: 'user', content: 'CLAUDE-ROUTE-PROMPT' }, uuid: 'u1', timestamp: '2026-10-17T03:00:00.000Z' },
    {
      type: 'assistant',
      message: { role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'tool_use', id: 'toolu_r1', name: 'Read', input: { file_path: 'CLAUDE-ROUTE-CALL.md' } }] },
      uuid: 'a1',
      timestamp: '2026-10-17T03:00:01.000Z',
    },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_r1', content: 'CLAUDE-ROUTE-TOOL-RESULT' }] }, uuid: 'r1', timestamp: '2026-10-17T03:00:02.000Z' },
  ].map((line) => JSON.stringify(line)).join('\n')}\n`);
  const db = makeWorkerRouteFixture({ workerId: 'w-route-claude', provider: 'claude', transcriptPath });
  configureWorkerRoute({ db, workerId: 'w-route-claude', provider: 'claude', transcriptPath });
  const { req, res, url } = readerReqRes('GET', WORKER_TRANSCRIPT_PATH('w-route-claude'));

  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.child.key, 'claude:w-route-claude');
  assert.equal(res.body.child.provider, 'claude');
  const kinds = (res.body.messages || []).map((m) => m.metadata && m.metadata.kind);
  assert.ok(kinds.includes('tool_call') && kinds.includes('tool_result'), `tool rows served (kinds: ${kinds.join(',')})`);
  db.close();
});

test('a query parameter the worker route does not define is a 400 invalid_request', async () => {
  const transcriptPath = path.join(WORKER_REVIEW_DIR, 'rollout-route-query.jsonl');
  writeCodexWorkerRollout(transcriptPath);
  const db = makeWorkerRouteFixture({ workerId: 'w-route-query', provider: 'codex', transcriptPath });
  const calls = configureWorkerRoute({ db, workerId: 'w-route-query', provider: 'codex', transcriptPath });
  for (const bad of ['?path=/etc/passwd', '?provider=claude', '?key=codex:other', '?secret=abc', '?cursor=a&cursor=b']) {
    const { req, res, url } = readerReqRes('GET', `${WORKER_TRANSCRIPT_PATH('w-route-query')}${bad}`);
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 400, `${bad} -> ${res.statusCode} ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error, 'invalid_request');
  }
  assert.equal(calls.pool.length, 0, 'a rejected query never queues pool work');
  db.close();
});

test('meta: a cursor minted for a native child is refused on the worker route with 409 cursor_expired', async () => {
  const nativePath = path.join(WORKER_REVIEW_DIR, 'native-child-page.jsonl');
  const nativeLines = Array.from({ length: 150 }, (_, i) => ({
    type: 'assistant',
    message: { role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: `native-row-${i}-${'x'.repeat(2048)}` }] },
    uuid: `na${i}`,
    timestamp: '2026-10-17T04:00:00.000Z',
  }));
  fs.writeFileSync(nativePath, `${nativeLines.map((line) => JSON.stringify(line)).join('\n')}\n`);

  const transcriptPath = path.join(WORKER_REVIEW_DIR, 'rollout-route-forged.jsonl');
  writeCodexWorkerRollout(transcriptPath);
  const db = makeWorkerRouteFixture({ workerId: 'w-route-forged', provider: 'codex', transcriptPath });
  const calls = configureWorkerRoute({ db, workerId: 'w-route-forged', provider: 'codex', transcriptPath });
  const secret = Buffer.alloc(32, 9).toString('hex');

  // A REAL native-child cursor, minted with the same process secret through the real reader.
  const nativeFirst = await realReadPage({
    leadId: 'lead-review', providerRoot: 'root-review', key: 'claude:agent-native', provider: 'claude',
    transcriptPath: nativePath, item: { id: 'agent-native', provider: 'claude', label: 'Native Child' },
  }, { cursor: '', cursorSecret: secret });
  assert.equal(typeof nativeFirst.nextCursor, 'string', 'the native child issued a cursor to forge with');

  // Replay it on the worker route: the payload binds lead/root/key/provider/path, none of which match.
  const { req, res, url } = readerReqRes('GET', `${WORKER_TRANSCRIPT_PATH('w-route-forged')}?cursor=${encodeURIComponent(nativeFirst.nextCursor)}`);
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 409, `expected 409, got ${res.statusCode} ${JSON.stringify(res.body)}`);
  assert.equal(res.body.code, 'cursor_expired');
  assert.equal(res.body.messages, undefined, 'no page is served from a foreign cursor');
  assert.equal(calls.pool.length, 1, 'the worker target itself resolved; the CURSOR is what was refused');
  db.close();
});

// PRODUCTION lead exit-cleanup factory — the orchestration factory in lib/session-create/lead-route-launch
// that response.js and server.js both call — exercised directly, the same way the token-revoke test exercises the exported
// worker helper. It proves the native/legacy split, the exact-owner capture and the proof gate without
// reconstructing any handler's free-variable closure.
test('the production lead cleanup factory revokes the exact legacy owner and never touches files', async () => {
  const routeLaunch = require('../lib/session-create/lead-route-launch');
  const lifetime = require('../lib/session-create/native-lead-lifetime');
  const revoked = [];
  const rowDeletes = [];
  const ownership = { token: 'ctml_legacy_exit', ctmSessionId: 'sess-legacy-exit', processGeneration: 5, providerThreadId: 'thread-5' };
  const factory = routeLaunch.createLeadRouteLifetimeCleanup({
    sessionId: 'sess-legacy-exit', ownership, hosted: true,
    deps: {
      supervisor: { revokeLeadToken: async (token) => { revoked.push(token); return { ok: true }; } },
      store: { deleteSessionLeadToken: async (row) => { rowDeletes.push(row.token); return 1; } },
    },
  });
  assert.equal(factory.hasPrivateRecord, false, 'a routed/legacy owner has no native record');
  assert.equal(factory.ownership.token, ownership.token, 'the EXACT captured owner travels with the factory');

  const outcome = await lifetime.runLeadRouteLifetimeCleanup(factory, null, { reason: 'session-exit' });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.filesRemoved, false, 'a non-native owner has no native files');
  assert.deepEqual(revoked, ['ctml_legacy_exit'], 'the exact captured token is revoked through the injected supervisor');
  assert.deepEqual(rowDeletes, ['ctml_legacy_exit'], 'and the exact durable row through the injected store');
});

test('a null exit event revokes the owner but cannot delete a native host\'s files (proof gate)', async () => {
  const lifetime = require('../lib/session-create/native-lead-lifetime');
  const routeLaunch = require('../lib/session-create/lead-route-launch');
  const FP = 'b'.repeat(64);
  const REF = 'c'.repeat(32);
  const state = { commits: 0, releases: 0 };
  const lease = {
    fingerprint: FP, settingsRef: REF, endpoint: 'https://127.0.0.1:3460/native-lead/v1',
    commit() { state.commits += 1; return true; },
    isCommitted: () => state.commits > 0,
    async release() { state.releases += 1; return { ok: true, filesRemoved: true }; },
  };
  const ownership = { token: 'ctml_native_exit', ctmSessionId: 'sess-native-exit', processGeneration: 6, providerThreadId: 'thread-6',
    nativeTransport: 'mtls-v1', nativeCertFingerprint: FP, nativeSettingsRef: REF };
  const phases = [];
  const registered = lifetime.rememberPreparedLeadRouteLifetime({
    sessionId: 'sess-native-exit', ownership, lease,
    rowRevoke: async () => { phases.push('row'); return true; },
    grantRevoke: async () => { phases.push('grant'); return true; },
  });
  assert.equal(registered.ok, true);
  lifetime.commitLeadRouteLifetime(registered.capture);   // the process consumed the lease

  const factory = routeLaunch.createLeadRouteLifetimeCleanup({
    sessionId: 'sess-native-exit', ownership, hosted: true,
    deps: { supervisor: { revokeLeadToken: async () => ({ ok: true }) }, store: { deleteSessionLeadToken: async () => 1 } },
  });
  const noEvent = await lifetime.runLeadRouteLifetimeCleanup(factory, null, { reason: 'handler-without-event' });
  assert.equal(noEvent.filesRetained, true, 'without a validated event the consumed files are RETAINED');
  assert.equal(state.releases, 0);
  assert.deepEqual(phases, ['row', 'grant'], 'the exact owner phases still run exactly once');

  const proven = await lifetime.runLeadRouteLifetimeCleanup(factory,
    { exitCode: 0, signal: 0, spawnFailed: false, exitSource: 'eof' }, { reason: 'session-exit' });
  assert.equal(proven.filesRemoved, true, 'the real hosted event is what completes the file phase');
  assert.equal(state.releases, 1);
});

// Route-level coverage for GET /api/sessions/:id/transcripts -- the
// 1→N agent-session → transcript-file map plus the origin classification. Pure DB read, no fs and no
// step-up, so the whole contract is provable on a cloned database: one agents[] entry per agent_sessions
// row, files[] from transcript_files (firehose domain), the origin rule for a foreign id and for this
// instance's own id, and a 404 for a session that does not exist.
describe('GET /api/sessions/:id/transcripts (multi-machine)', () => {
  const { withClonedDb } = require('../tests/helpers/temp-db');
  const dbModule = require('../db');
  const instanceIdentityAccess = require('../lib/instance-identity-access');

  function configureWithDb(mod) {
    sessionsApi.configure({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      delegateWorker,
      oauthProxySupervisor: { extendWorkerToken: async () => {} },
      dbModule: mod,
    });
  }

  async function get(pathname) {
    const { req, res, url } = fakeReqRes('GET', pathname);
    const matched = await dispatchApi(req, res, url);
    assert.equal(matched, true, `${pathname} must be dispatched by lib/api-router.js`);
    return res;
  }

  function seedSession(id, originInstanceId) {
    dbModule.dbFor('ctm_sessions')
      .prepare("INSERT OR IGNORE INTO ctm_sessions (id, provider, origin_instance_id, updated_at) VALUES (?, 'claude', ?, datetime('now'))")
      .run(id, originInstanceId);
    return id;
  }
  function seedAgent(agentSessionId, ctmSessionId, { provider = 'claude', hostname = '', resumeId = '', jsonlPath = '' } = {}) {
    dbModule.dbFor('agent_sessions').prepare(
      "INSERT OR REPLACE INTO agent_sessions (agent_session_id, ctm_session_id, provider, hostname, provider_resume_id, jsonl_path, file_size, modified_at, origin_instance_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, 4096, '2026-05-01T00:00:00.000Z', ?, datetime('now'))"
    ).run(agentSessionId, ctmSessionId, provider, hostname, resumeId, jsonlPath, 'inst-remote');
  }
  function seedFile(jsonlPath, agentSessionId, ctmSessionId, { size = 10, mtimeMs = 5, offset = 0, status = 'ok', updatedAt = '2026-05-01T00:00:00.000Z' } = {}) {
    dbModule.dbFor('transcript_files').prepare(
      'INSERT OR REPLACE INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id, provider, size, mtime_ms, offset, status, updated_at) VALUES (?, ?, ?, \'claude\', ?, ?, ?, ?, ?)'
    ).run(jsonlPath, agentSessionId, ctmSessionId, size, mtimeMs, offset, status, updatedAt);
  }

  test('one agents[] entry per agent_sessions row, files[] from transcript_files, origin classified', async () => {
    await withClonedDb(async () => {
      configureWithDb(dbModule);
      const id = seedSession('mm-route-1', 'inst-elsewhere-9999');
      seedAgent('a-birth', id, { hostname: 'example-host', resumeId: 'resume-1', jsonlPath: '/tmp/a-birth.jsonl' });
      seedAgent('a-second', id, { provider: 'codex', hostname: 'here', jsonlPath: '/tmp/a-second.jsonl' });
      seedFile('/tmp/a-birth.jsonl', 'a-birth', id, { size: 11, mtimeMs: 1, offset: 3, status: 'ok', updatedAt: '2026-05-01T00:00:00.000Z' });
      seedFile('/tmp/a-birth.bak', 'a-birth', id, { size: 12, mtimeMs: 2, offset: 4, status: 'partial', updatedAt: '2026-05-02T00:00:00.000Z' });
      seedFile('/tmp/a-second.jsonl', 'a-second', id, { size: 13, mtimeMs: 3 });

      const res = await get(`/api/sessions/${id}/transcripts`);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.ctmSessionId, id);
      assert.equal(res.body.originInstanceId, 'inst-elsewhere-9999');
      assert.equal(res.body.origin, 'other_instance', 'a foreign origin id is another instance');
      assert.equal(res.body.originHostname, 'example-host', 'the host comes from the first agent row by created_at');
      assert.deepEqual(res.body.replicas, [], 'a later change owns the replica list; it is empty until then');

      const byAgent = new Map(res.body.agents.map((agent) => [agent.agentSessionId, agent]));
      assert.deepEqual([...byAgent.keys()].sort(), ['a-birth', 'a-second']);
      assert.deepEqual(byAgent.get('a-birth'), {
        agentSessionId: 'a-birth', provider: 'claude', originInstanceId: 'inst-remote', hostname: 'example-host',
        providerResumeId: 'resume-1', jsonlPath: '/tmp/a-birth.jsonl', fileSize: 4096,
        modifiedAt: '2026-05-01T00:00:00.000Z',
        files: [
          { jsonlPath: '/tmp/a-birth.bak', size: 12, mtimeMs: 2, offset: 4, status: 'partial' },
          { jsonlPath: '/tmp/a-birth.jsonl', size: 11, mtimeMs: 1, offset: 3, status: 'ok' },
        ],
      });
      assert.equal(byAgent.get('a-second').files.length, 1);
      assert.equal(byAgent.get('a-second').files[0].jsonlPath, '/tmp/a-second.jsonl');
    }, { dbModule });
  });

  test('a session whose origin is THIS instance classifies as this_instance', async () => {
    await withClonedDb(async () => {
      configureWithDb(dbModule);
      // Read the id the route itself will compare against, so the assertion never depends on how this
      // clone bootstrapped its identity: with no identity row at all, an origin is unknown -- not a claim.
      const thisId = String(instanceIdentityAccess.getInstanceIdentity({ required: false })?.instanceId || '');
      const id = seedSession('mm-route-2', thisId || 'inst-nowhere');
      seedAgent('a-here', id, { hostname: 'here' });
      const res = await get(`/api/sessions/${id}/transcripts`);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.thisInstanceId, thisId);
      assert.equal(res.body.origin, thisId ? 'this_instance' : 'unknown');
    }, { dbModule });
  });

  test('an unknown session id is a 404 session_not_found, never an empty map', async () => {
    await withClonedDb(async () => {
      configureWithDb(dbModule);
      const res = await get('/api/sessions/does-not-exist-mm/transcripts');
      assert.equal(res.statusCode, 404);
      assert.deepEqual(res.body, { ok: false, error: 'session_not_found' });
    }, { dbModule });
  });
});
