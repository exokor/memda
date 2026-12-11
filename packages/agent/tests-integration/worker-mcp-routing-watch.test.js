'use strict';

// The wait request carries the rule cell's watch mode.
// Two halves, one file: resolveWorkerWaitResult (llm/worker-mcp-routing.js) reads the cell and
// hands the mode to a recording fake CTM client, and memory/ctm-context-client.js puts it on
// the wire -- with 'on' (CTM's default) omitted, so an unchanged request keeps its exact URL.

const { test, before, after, beforeEach, afterEach, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const store = require('../lib/helper-rules/store');
const hook = require('../lib/helper-rules/lead-call-hook');
const { resolveWorkerWaitResult } = require('../llm/worker-mcp-routing');

const REPORT_CAP = 64 * 1024;
const WATCH_CELL = (route) => `wait-watch|default|${route}`;

let dir;
let db;
let requests;
const fakeClient = {
  async workerStatus(id, options) {
    requests.push({ call: 'workerStatus', id, options });
    return { ctm_session_id: id, status: 'working' };
  },
  async waitForWorkers(options) {
    requests.push({ call: 'waitForWorkers', options });
    return { woke_on: 'timeout', waited_ms: 1, workers: [] };
  },
};

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-worker-mcp-routing-watch-'));
  cloneDb(dir);
  db = brain.getDb();
});

after(() => {
  try { brain.closeDb(true); } catch { /* expected: the handle may already be closed by a failed initDb */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
  hook._resetForTests();
});

/** The route of a worker has to be on record before the wait can name its cell. */
function recordWorker(ctmSessionId, route, agentSessionId = 'lead-1') {
  hook.recordLeadToolCall({
    agentSessionId,
    tool: 'memda_delegate_implementation',
    args: {},
    result: { ctm_session_id: ctmSessionId, delegation_invocation_id: `inv-${ctmSessionId}`, worker_profile: 'implementation', route },
    at: Date.now(),
  });
}

function watchOptionOf(index = 0) {
  const entry = requests[index];
  const options = entry.call === 'workerStatus' ? entry.options : entry.options;
  return Object.prototype.hasOwnProperty.call(options, 'watch') ? options.watch : undefined;
}

test('a vetoed route cell sends watch=off on the single-worker wait', async () => {
  recordWorker('w-veto', 'route-veto');
  store.setCellState(db, WATCH_CELL('route-veto'), { state: 'on', user_veto: 1 });
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: 'w-veto', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].call, 'workerStatus');
  assert.equal(watchOptionOf(0), 'off');
});

test('an off route cell sends watch=off — an off cell parks its watcher (silent is retired)', async () => {
  recordWorker('w-off', 'route-off');
  store.setCellState(db, WATCH_CELL('route-off'), { state: 'off', user_veto: 0 });
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: 'w-off', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  assert.equal(watchOptionOf(0), 'off');
});

test('every cell state maps to off or CTM\'s default — never silent', async () => {
  const table = [];
  for (const state of ['on', 'off', 'probe']) {
    for (const veto of [0, 1]) table.push({ state, veto });
  }
  for (const { state, veto } of table) {
    const route = `route-t-${state}-${veto}`;
    const worker = `w-t-${state}-${veto}`;
    const lead = `lead-t-${state}-${veto}`;
    // A veto always lands on `off`; otherwise the cell's own state decides.
    store.setCellState(db, WATCH_CELL(route), { state: veto === 1 ? 'off' : state, user_veto: veto });
    recordWorker(worker, route, lead);
    requests = [];
    await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: worker, parent_agent_session_id: lead }, REPORT_CAP);
    const watch = watchOptionOf(0);
    assert.notEqual(watch, 'silent', `state=${state} veto=${veto} must never send silent`);
    assert.equal(watch, state === 'off' || veto === 1 ? 'off' : undefined, `state=${state} veto=${veto}`);
  }
});

test('a probe cell and a missing row both omit the watch option (CTM default "on")', async () => {
  recordWorker('w-probe', 'route-probe');
  recordWorker('w-missing', 'route-missing');
  store.setCellState(db, WATCH_CELL('route-probe'), { state: 'probe', user_veto: 0 });
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: 'w-probe', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: 'w-missing', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  assert.equal('watch' in requests[0].options, false, 'probe is CTM default behaviour');
  assert.equal('watch' in requests[1].options, false, 'no row means on');
});

test('a wait for a worker with no recorded route omits the watch option', async () => {
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: 'w-unknown', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  assert.equal('watch' in requests[0].options, false);
});

test('a route wait never carries watch', async () => {
  recordWorker('w-route', 'route-off');
  store.setCellState(db, WATCH_CELL('route-off'), { state: 'off', user_veto: 0 });
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { route: 'route-off', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  assert.equal(requests[0].call, 'waitForWorkers', 'a route wait is the whole-set route');
  assert.equal('watch' in requests[0].options, false);
});

test('a whole-set wait takes the most restrictive mode over the lead\'s recorded workers', async () => {
  recordWorker('w-off-2', 'route-off');
  recordWorker('w-on-2', 'route-on');
  store.setCellState(db, WATCH_CELL('route-off'), { state: 'off', user_veto: 0 });
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  assert.equal(watchOptionOf(0), 'off');

  // A vetoed worker is off too: off is the only non-default mode left (silent is retired).
  recordWorker('w-veto', 'route-veto');
  store.setCellState(db, WATCH_CELL('route-veto'), { state: 'on', user_veto: 1 });
  requests = [];
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  assert.equal(watchOptionOf(0), 'off');
});

test('a whole-set wait with no recorded worker omits the watch option', async () => {
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { parent_agent_session_id: 'lead-none' }, REPORT_CAP);
  assert.equal('watch' in requests[0].options, false);
});

test('a plain status read never carries watch', async () => {
  recordWorker('w-off', 'route-off');
  store.setCellState(db, WATCH_CELL('route-off'), { state: 'off', user_veto: 0 });
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_status', { ctm_session_id: 'w-off', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  assert.equal('watch' in requests[0].options, false, 'only a wait starts a watcher');
});

// --- the three fail-open paths ------------------------------------------
// `watchModeFor` returns null on three fallbacks -- CTM then runs its default `on` watcher at full
// rate. Each fallback is counted per reason so the dominant cause can be named later. The return
// value is unchanged on every path (a null is still an omitted `watch` parameter).

/** The three per-reason counters, without the window's start time. */
function fallbackCounts() {
  const counts = hook.watchFallbackCounts();
  return {
    unknown_worker: counts.unknown_worker,
    no_lead_workers: counts.no_lead_workers,
    hook_error: counts.hook_error,
  };
}

const NO_FALLBACKS = { unknown_worker: 0, no_lead_workers: 0, hook_error: 0 };

test('an unknown worker id counts unknown_worker alone and still omits watch', async () => {
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: 'w-unknown', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  assert.equal('watch' in requests[0].options, false, 'null is still "no watch parameter"');
  assert.deepEqual(fallbackCounts(), { ...NO_FALLBACKS, unknown_worker: 1 });
});

test('a no-id wait for a lead with no recorded workers counts no_lead_workers alone', async () => {
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { parent_agent_session_id: 'lead-none' }, REPORT_CAP);
  assert.equal('watch' in requests[0].options, false, 'null is still "no watch parameter"');
  assert.deepEqual(fallbackCounts(), { ...NO_FALLBACKS, no_lead_workers: 1 });
});

test('a hook that throws counts hook_error alone and never fails the wait', async () => {
  const original = hook.workerRouteOf;
  hook.workerRouteOf = () => { throw new Error('hook unavailable'); };
  try {
    await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: 'w-boom', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  } finally {
    hook.workerRouteOf = original;
  }
  assert.equal('watch' in requests[0].options, false, 'the wait itself still completed');
  assert.deepEqual(fallbackCounts(), { ...NO_FALLBACKS, hook_error: 1 });
});

test('a route wait and a known-worker wait increment no counter at all', async () => {
  // A route wait starts no watcher by design -- it is not a fallback.
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { route: 'route-off', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  assert.equal(requests[0].call, 'waitForWorkers');
  assert.deepEqual(fallbackCounts(), NO_FALLBACKS);

  // A known worker with a recorded route: the cell decides the mode, so nothing failed open.
  recordWorker('w-known-on', 'route-on');
  recordWorker('w-known-off', 'route-off');
  store.setCellState(db, WATCH_CELL('route-off'), { state: 'off', user_veto: 0 });
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: 'w-known-on', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: 'w-known-off', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  assert.equal(watchOptionOf(1), undefined, 'the known on-cell stays CTM default');
  assert.equal(watchOptionOf(2), 'off', 'the known off-cell still parks its watcher');
  assert.deepEqual(fallbackCounts(), NO_FALLBACKS);
});

test('each path reports its own reason and the id the wait was made with', async () => {
  const seen = [];
  const original = { workerRouteOf: hook.workerRouteOf, noteWatchFallback: hook.noteWatchFallback };
  hook.noteWatchFallback = (reason, workerId) => seen.push([reason, workerId]);
  try {
    await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: 'w-unknown', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
    await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { parent_agent_session_id: 'lead-none' }, REPORT_CAP);
    hook.workerRouteOf = () => { throw new Error('hook unavailable'); };
    await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: 'w-boom', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  } finally {
    Object.assign(hook, original);
  }
  assert.deepEqual(seen, [
    ['unknown_worker', 'w-unknown'],
    ['no_lead_workers', 'lead-none'],
    ['hook_error', 'w-boom'],
  ]);
});

test('a hook without the counter is skipped, never a crash', async () => {
  const original = hook.noteWatchFallback;
  hook.noteWatchFallback = undefined;
  try {
    await resolveWorkerWaitResult(fakeClient, 'memda_worker_wait', { ctm_session_id: 'w-unknown', parent_agent_session_id: 'lead-1' }, REPORT_CAP);
  } finally {
    hook.noteWatchFallback = original;
  }
  assert.equal('watch' in requests[0].options, false, 'the wait is unaffected by a missing counter');
});

test('the counts are a fresh copy, ignore an unknown reason, and carry exactly four keys', () => {
  hook.noteWatchFallback('not_a_reason', 'w-1');
  const counts = hook.watchFallbackCounts();
  assert.deepEqual(Object.keys(counts).sort(), ['hook_error', 'no_lead_workers', 'since', 'unknown_worker']);
  assert.equal(typeof counts.since, 'string');
  assert.deepEqual(fallbackCounts(), NO_FALLBACKS, 'an unlisted reason is not a fallback this module counts');
  counts.unknown_worker = 99;
  assert.equal(hook.watchFallbackCounts().unknown_worker, 0, 'a caller cannot mutate the tally through the copy');
  assert.deepEqual(hook.WATCH_FALLBACK_REASONS, ['unknown_worker', 'no_lead_workers', 'hook_error']);
});

describe('ctm-context-client builds the wait URLs', () => {
  const ctmContextClient = require('../memory/ctm-context-client');
  let originalFetch;
  let savedEnv;
  let fetched;
  let responsePlan;

  function fakeResponse(status, body) {
    const text = JSON.stringify(body);
    return { ok: status >= 200 && status < 300, status, statusText: String(status), async text() { return text; } };
  }

  beforeEach(() => {
    originalFetch = global.fetch;
    savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN };
    process.env.CTM_API_BASE_URL = 'http://ctm-context-client-watch.test';
    delete process.env.CTM_TOKEN;
    fetched = [];
    responsePlan = { status: 200, body: { woke_on: 'terminal', waited_ms: 1, workers: [] } };
    global.fetch = async (url) => {
      fetched.push(String(url));
      return fakeResponse(responsePlan.status, responsePlan.body);
    };
    ctmContextClient.resetApiState();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test('workerStatus: watch rides the wait URL, and an omitted mode stays byte-identical', async () => {
    await ctmContextClient.workerStatus('w-1', { waitMs: 60000, watch: 'silent' });
    assert.match(fetched[0], /\/api\/sessions\/w-1\/worker-status\?include_report=1&wait_ms=60000&watch=silent$/);
    await ctmContextClient.workerStatus('w-1', { waitMs: 60000 });
    assert.match(fetched[1], /\/api\/sessions\/w-1\/worker-status\?include_report=1&wait_ms=60000$/, 'no watch param at all');
    await ctmContextClient.workerStatus('w-1', { waitMs: 60000, watch: 'on' });
    assert.equal(new URL(fetched[2]).searchParams.has('watch'), false, '"on" is CTM\'s own default and is never sent');
  });

  test('workerStatus: every split call of a long wait carries the mode', async () => {
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    global.setTimeout = () => 0;
    global.clearTimeout = () => {};
    try {
      await ctmContextClient.workerStatus('w-1', { waitMs: 540000, watch: 'off' });
    } finally {
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
    }
    assert.equal(fetched.length, 1, 'a non-timeout wake ends the split at the first call');
    assert.match(fetched[0], /wait_ms=240000&watch=off$/);
  });

  test('waitForWorkers: watch rides the whole-set wait URL too', async () => {
    await ctmContextClient.waitForWorkers({ leadAgentSessionId: 'lead-1', waitMs: 60000, watch: 'silent' });
    assert.match(fetched[0], /\/api\/sessions\/workers\/wait\?include_report=1&lead_agent_session_id=lead-1&wait_ms=60000&watch=silent$/);
    await ctmContextClient.waitForWorkers({ leadAgentSessionId: 'lead-1', waitMs: 60000 });
    assert.equal(new URL(fetched[1]).searchParams.has('watch'), false);
  });
});
