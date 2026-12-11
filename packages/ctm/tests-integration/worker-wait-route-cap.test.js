'use strict';

// The Codex hold cap on
// both CTM wait routes.
//
// Codex errors an MCP tool call after 300 s and ignores progress notifications, so a Codex LEAD
// must never park past that ceiling: `wait_ms` is held at CODEX_LEAD_WAIT_CAP_MS (280,000) --
// 20 s of headroom for the status payload and the stdio hop. A Claude lead keeps the existing
// 540,000 maximum, and a caller whose harness cannot be read is NEVER capped (an unknown harness
// must not silently shorten a wait it cannot justify).
//
// The two routes are driven through the real router and the real lib/api/sessions.js handlers;
// the ONE thing faked is `workerObservability.waitForWorkers`, which is where the effective
// `waitMs` lands ("assert the waitMs handed to workerObservability.waitForWorkers"). No
// waiter is ever parked for real, so nothing has to be released or timed out.

const test = require('node:test');
const assert = require('node:assert/strict');

const sessionsApi = require('../lib/api/sessions');
const obs = require('../lib/session-create/worker-observability');
const { dispatchApi } = require('../lib/api-router');

const RUNTIME_TOKEN = 'route-cap-test-token-' + 'c'.repeat(24);
// The two constants under test, restated here rather than imported: lib/api/sessions.js exports
// only { configure, register }, and a test that reads the cap out of the implementation cannot
// catch the implementation changing it.
const CODEX_CAP_MS = 280000;
const CLAUDE_MAX_MS = 540000;

const realWaitForWorkers = obs.waitForWorkers;
const captured = [];

function fakeHandle(options) {
  captured.push(options);
  return {
    promise: Promise.resolve({ why: 'timeout', workerId: null, detail: null, decisions: [] }),
    release() {},
    setGeneration() {},
  };
}

function fakeReqRes(method, pathname) {
  const req = { method, headers: { authorization: `Bearer ${RUNTIME_TOKEN}` } };
  const res = {
    statusCode: null,
    body: null,
    writableEnded: false,
    on() {},
    writeHead(code) { this.statusCode = code; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
  return { req, res, url: new URL(`http://127.0.0.1${pathname}`) };
}

const LEAD_CTM_ID = 'lead-live';

// `liveLeadType` -> what the live session map answers for the lead ('codex' | 'claude' | null =
// "not in memory", which sends the route to the agent_sessions row). `agentRow` is that row.
function configureRoutes({ liveLeadType = null, agentRow = null } = {}) {
  sessionsApi.configure({
    sendJsonResponse: (res, statusCode, payload) => { res.statusCode = statusCode; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: (id) => (id === LEAD_CTM_ID && liveLeadType ? { id, type: liveLeadType } : null),
    delegateWorker: {
      getWorkerStatus: () => ({ status: 'working', generation: 1 }),
      resolveParentCtmSessionId: () => ({ parent_ctm_session_id: LEAD_CTM_ID, parent_resolution: 'live' }),
      markAcknowledged: () => {},
      markConsumed: () => {},
      markAgentConsumed: () => {},
    },
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {
      getWorkerSession: () => ({ ctm_session_id: 'w-1', parent_ctm_session_id: LEAD_CTM_ID, route_alias: 'route-a', model: 'model-b' }),
      getAgentSessionByCtmId: () => agentRow,
      listWorkerSessionsByParent: () => [],
    },
  });
}

// The single-worker wait and the whole-set wait, both asking for the SAME ceiling-wide wait.
const SINGLE_PATH = `/api/sessions/w-1/worker-status?wait_ms=${CLAUDE_MAX_MS}&lead_agent_session_id=lead-thread`;
const WHOLE_SET_PATH = `/api/sessions/workers/wait?lead_agent_session_id=lead-thread&wait_ms=${CLAUDE_MAX_MS}`;

async function runWait(pathname) {
  const { req, res, url } = fakeReqRes('GET', pathname);
  await dispatchApi(req, res, url);
  assert.equal(res.statusCode, 200, `${pathname} answered ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.equal(captured.length, 1, `${pathname} must create exactly one waiter`);
  return captured[0];
}

test.before(() => {
  process.env.CTM_TOKEN = RUNTIME_TOKEN;
  obs.waitForWorkers = fakeHandle;
  // The router is a module-level singleton: register() runs exactly once per process.
  configureRoutes();
  sessionsApi.register();
});

test.after(() => {
  obs.waitForWorkers = realWaitForWorkers;
  delete process.env.CTM_TOKEN;
});

test('a Codex lead asking for 540000 is held at 280000 on both wait routes', async () => {
  configureRoutes({ liveLeadType: 'codex' });

  captured.length = 0;
  assert.equal((await runWait(SINGLE_PATH)).waitMs, CODEX_CAP_MS, 'single-worker wait');

  captured.length = 0;
  assert.equal((await runWait(WHOLE_SET_PATH)).waitMs, CODEX_CAP_MS, 'whole-set wait');
});

test('a Claude lead keeps the full 540000 on both wait routes', async () => {
  configureRoutes({ liveLeadType: 'claude' });

  captured.length = 0;
  assert.equal((await runWait(SINGLE_PATH)).waitMs, CLAUDE_MAX_MS, 'single-worker wait');

  captured.length = 0;
  assert.equal((await runWait(WHOLE_SET_PATH)).waitMs, CLAUDE_MAX_MS, 'whole-set wait');
});

test('a lead whose harness is unknown is not capped on either route', async () => {
  // Not in the live session map, no agent_sessions row: the harness cannot be read.
  configureRoutes({ liveLeadType: null, agentRow: null });

  captured.length = 0;
  assert.equal((await runWait(SINGLE_PATH)).waitMs, CLAUDE_MAX_MS, 'single-worker wait');

  captured.length = 0;
  assert.equal((await runWait(WHOLE_SET_PATH)).waitMs, CLAUDE_MAX_MS, 'whole-set wait');
});

test('a lead no longer in memory is read from its agent_sessions row (provider codex -> capped)', async () => {
  // The live map has dropped the lead (a cold/restored tab): the row is the only evidence, and
  // `provider` is the column the codebase already normalizes into a harness type.
  configureRoutes({ liveLeadType: null, agentRow: { provider: 'codex' } });

  captured.length = 0;
  assert.equal((await runWait(SINGLE_PATH)).waitMs, CODEX_CAP_MS, 'single-worker wait');

  captured.length = 0;
  assert.equal((await runWait(WHOLE_SET_PATH)).waitMs, CODEX_CAP_MS, 'whole-set wait');
});

test('a row for a Claude lead is not capped either', async () => {
  configureRoutes({ liveLeadType: null, agentRow: { provider: 'claude' } });

  captured.length = 0;
  assert.equal((await runWait(WHOLE_SET_PATH)).waitMs, CLAUDE_MAX_MS);
});

test('the cap is a ceiling, never a floor, and the [1000, 540000] clamp still runs', async () => {
  configureRoutes({ liveLeadType: 'codex' });

  captured.length = 0;
  const shortWait = await runWait(`/api/sessions/workers/wait?lead_agent_session_id=lead-thread&wait_ms=1500`);
  assert.equal(shortWait.waitMs, 1500, 'a wait under the cap is untouched');

  captured.length = 0;
  const tooSmall = await runWait(`/api/sessions/workers/wait?lead_agent_session_id=lead-thread&wait_ms=10`);
  assert.equal(tooSmall.waitMs, 1000, 'WORKER_WAIT_MIN_MS still wins below the floor');

  captured.length = 0;
  const noParam = await runWait(`/api/sessions/workers/wait?lead_agent_session_id=lead-thread`);
  assert.equal(noParam.waitMs, 240000, 'the default 240000 is already under the 280000 ceiling');
});

test('the cap does not apply without a lead to read: no lead_agent_session_id means no caller harness', async () => {
  // The single-id route's wait is bearer-gated but the lead param is optional; with no lead
  // supplied there is no caller harness to read, so nothing is capped.
  configureRoutes({ liveLeadType: 'codex' });
  captured.length = 0;
  const opts = await runWait(`/api/sessions/w-1/worker-status?wait_ms=${CLAUDE_MAX_MS}`);
  assert.equal(opts.waitMs, CLAUDE_MAX_MS);
  assert.equal(opts.leadId, null);
});

test('the capped wait is what the whole-set wait hands its route-scoped waiter too', async () => {
  // `?route=` parks on an alias hold instead of the lead's workers. It shares the one waitMs the
  // route computed, so it inherits the Codex cap rather than re-deriving an uncapped value.
  configureRoutes({ liveLeadType: 'codex' });
  const realWaitForRouteClear = obs.waitForRouteClear;
  const routeCalls = [];
  obs.waitForRouteClear = (options) => {
    routeCalls.push(options);
    return { promise: Promise.resolve({ why: 'timeout' }), release() {} };
  };
  try {
    const { req, res, url } = fakeReqRes('GET', `/api/sessions/workers/wait?lead_agent_session_id=lead-thread&wait_ms=${CLAUDE_MAX_MS}&route=route-a`);
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 200);
    assert.equal(routeCalls.length, 1);
    assert.equal(routeCalls[0].waitMs, CODEX_CAP_MS);
  } finally {
    obs.waitForRouteClear = realWaitForRouteClear;
  }
});
