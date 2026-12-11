'use strict';

// The worker-wait watcher.
//
// The watcher is the "anything wrong?" check a lead does by hand today, run while its
// `memda_worker_wait` is parked. These tests pin the contract:
//   A WAKE_LEAD reply resolves the parked wait at the tick, with the reason;
//   A code wake during an in-flight call wins, and the late reply is dropped;
//   Two consecutive failures resolve `watcher_unavailable` (no retry loop, no 3rd call);
//   The pin is the worker row's own route_alias:model, and a row without one starts nothing;
//   `silent` runs one tick in WATCH_SILENT_EVERY, records decisions, never wakes;
//   meta  50 parked waiters: never more than WATCH_MAX_CONCURRENT_CALLS calls in flight, every
//         code wake still resolves in its own tick, and no timer outlives a stopped watcher.
//
// The tick is driven by node:test's mock clock (setTimeout only -- the same global the
// production wiring uses), so a tick is an explicit `tick(30000)`, never a real 30 s sleep
// (test hygiene H-2). Every waiter is resolved or released before a test ends.

const test = require('node:test');
const assert = require('node:assert/strict');

const watcher = require('../lib/session-create/worker-wait-watcher');
const obs = require('../lib/session-create/worker-observability');

// Let every queued microtask / I/O callback of the current tick run.
async function flush(turns = 4) {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// One watcher tick per iteration: the tick's own re-arm lands during the flush, so the next
// `tick()` fires the following interval.
async function advanceTicks(t, count, ms = watcher.WATCH_INTERVAL_MS) {
  for (let i = 0; i < count; i += 1) {
    t.mock.timers.tick(ms);
    await flush();
  }
}

// A waiter wired exactly like lib/api/sessions.js wires it: the watcher rides the same handle.
// `ids` is the simple/single-id form; `rows` is the whole-set form the wait route now hands over
// (the waiter keeps every row's id, the watcher's targets shrink to the non-terminal rows).
function parkedWaiter({ ids, rows, mode, callModel, getStatus, readTail, workerRoute }) {
  const rowList = Array.isArray(rows) ? rows : null;
  const idList = rowList ? rowList.map((row) => row.ctm_session_id) : ids;
  return obs.waitForWorkers({
    ...(rowList ? { rows: rowList } : { workerIds: idList }),
    leadId: null,
    waitMs: 3600000, // longer than any tick count below, so only the watcher (or release) can resolve it
    generationById: Object.fromEntries(idList.map((id) => [id, 1])),
    watchMode: mode,
    callModel,
    getStatus: getStatus || (() => ({ status: 'working', turns: 3 })),
    readTail: readTail || (async () => 'last lines of the transcript'),
    workerRoute: workerRoute || (() => ({ route: 'route-a', model: 'model-b' })),
  });
}

// A durable worker row in the shape lib/api/sessions.js reads: `terminal_status`/`terminal_at`
// are stamped only at a real exit, and `consumed_at` marks delivered mail.
function workerRow(ctm_session_id, extra = {}) {
  return { ctm_session_id, parent_ctm_session_id: 'lead-live', hidden_at: '', terminal_status: '', terminal_at: '', generation: 1, ...extra };
}

function terminalPublisher(workerId) {
  return obs.createWorkerObservability({
    getDeps: () => ({
      dbModule: {
        getWorkerSession: () => ({ ctm_session_id: workerId, generation: 1 }),
        updateWorkerSession: () => true, // the terminal audit persists its runtime_json through the owner path
      },
      getSession: () => null,
    }),
    readWorkerRuntime: () => ({}),
    getBaseStatus: () => ({}),
  }).publishWorkerEvent;
}

test.beforeEach(() => {
  watcher._resetForTests(); // drop anything an earlier test leaked (the leak assertion is the meta-test's)
});

test.after(() => {
  watcher._resetForTests();
});

test('mode on resolves the parked wait at the first tick with woke_on watcher and the reason', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const handle = parkedWaiter({
    ids: ['w-1'],
    mode: 'on',
    callModel: async (req) => {
      calls.push(req);
      return { ok: true, text: 'Sure:\n{"decision":"WAKE_LEAD","reason":"repeating the same failing command"}\n' };
    },
    getStatus: () => ({
      status: 'working', turns: 12, last_activity_at: 111, observation_repeats: 3,
      request_budget: { requestCount: 7, completedToolCalls: 20, incomplete_streams: 2 },
      advisories: [{ kind: 'no_verified_write_action' }], repeated_error: { code: 'E1' }, ignored_extra: 'nope',
    }),
  });
  assert.equal(obs.waiterCount(), 1);
  await advanceTicks(t, 1);
  const result = await handle.promise;

  assert.equal(result.why, 'watcher');
  assert.equal(result.workerId, 'w-1');
  assert.equal(result.detail.reason, 'repeating the same failing command');
  assert.equal(calls.length, 1, 'exactly one model call at the first tick');
  assert.equal(calls[0].feature, 'lead-wait-watch');
  // The tick is attributed to the WATCHED WORKER (not the lead), which is what the
  // ledger row's session_id must be for the cell's own workers to sum to the cell's spend.
  assert.equal(calls[0].sessionId, 'w-1');
  assert.equal(calls[0].model, 'route-a:model-b');
  assert.equal(calls[0].system, watcher.WATCH_SYSTEM);
  assert.equal(calls[0].maxTokens, 300);
  assert.equal(calls[0].timeoutMs, watcher.WATCH_TIMEOUT_MS);
  const content = calls[0].messages[0].content;
  assert.ok(content.startsWith(JSON.stringify({
    status: 'working', turns: 12, last_activity_at: 111,
    request_budget: { requestCount: 7, completedToolCalls: 20, incompleteStreams: 2 },
    advisories: [{ kind: 'no_verified_write_action' }], repeated_error: { code: 'E1' }, observation_repeats: 3,
  })), content);
  assert.ok(content.endsWith('\n\nTranscript tail:\nlast lines of the transcript'), content);
  assert.deepEqual(result.decisions.map((d) => [d.worker_id, d.decision, d.silent]), [['w-1', 'WAKE_LEAD', false]]);
  assert.equal(obs.waiterCount(), 0);
  assert.equal(watcher._resetForTests(), 0, 'a resolved waiter leaves no watcher timer behind');
});

test('a terminal wake during an in-flight model call resolves terminal, and the late reply is dropped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const handle = parkedWaiter({
    ids: ['w-1'],
    mode: 'on',
    callModel: async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20000)); // still in flight when the worker finishes
      return { ok: true, text: '{"decision":"WAKE_LEAD","reason":"late reply must be ignored"}' };
    },
  });
  await advanceTicks(t, 1);
  assert.equal(calls, 1, 'the call is in flight');

  terminalPublisher('w-1')('w-1', 'terminal', { at_ms: 5 });
  const result = await handle.promise;
  assert.equal(result.why, 'terminal');
  assert.equal(result.workerId, 'w-1');
  assert.deepEqual(result.decisions, [], 'the code wake won; the watcher recorded nothing');

  t.mock.timers.tick(30000); // the late reply lands here: it must be dropped, not wake the lead
  await flush();
  assert.equal(calls, 1, 'a resolved waiter is never asked again');
  assert.deepEqual(result.decisions, []);
  assert.equal(obs.waiterCount(), 0);
  assert.equal(watcher._resetForTests(), 0);
});

test('two consecutive failures resolve watcher_unavailable after exactly two calls', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const handle = parkedWaiter({
    ids: ['w-1'],
    mode: 'on',
    callModel: async () => {
      calls += 1;
      if (calls === 1) throw new Error('ECONNRESET');
      return { ok: false, error: 'route_throttled' };
    },
  });
  await advanceTicks(t, 3);
  const result = await handle.promise;

  assert.equal(result.why, 'watcher_unavailable');
  assert.equal(result.workerId, 'w-1');
  assert.equal(result.detail.error, 'route_throttled');
  assert.equal(calls, 2, 'no retry loop: the second failure ends the watcher');
  assert.equal(obs.waiterCount(), 0);
  assert.equal(watcher._resetForTests(), 0);
});

test('a KEEP_WAITING between failures resets the consecutive counter', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const handle = parkedWaiter({
    ids: ['w-1'],
    mode: 'on',
    callModel: async () => {
      calls += 1;
      if (calls === 1) throw new Error('ECONNRESET');
      if (calls === 2) return { ok: true, text: '{"decision":"KEEP_WAITING","reason":"progressing"}' };
      return { ok: false, error: 'route_unavailable' };
    },
  });
  await advanceTicks(t, 4);
  const result = await handle.promise;

  assert.equal(result.why, 'watcher_unavailable');
  assert.equal(calls, 4, 'failure, KEEP_WAITING (the counter resets), failure, failure');
  assert.equal(result.detail.error, 'route_unavailable');
  assert.equal(watcher._resetForTests(), 0);
});

test('a reply with no decision string is a failure too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const handle = parkedWaiter({
    ids: ['w-1'],
    mode: 'on',
    callModel: async () => ({ ok: true, text: 'I think the worker is fine, honestly.' }),
  });
  await advanceTicks(t, 3);
  const result = await handle.promise;
  assert.equal(result.why, 'watcher_unavailable');
  assert.equal(result.detail.error, 'watch_reply_unparsed');
  assert.equal(watcher._resetForTests(), 0);
});

test('the pin is the worker row\'s own route_alias:model; a worker with no row route starts no watcher', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const pinned = parkedWaiter({
    ids: ['w-1', 'w-2'],
    mode: 'on',
    callModel: async (req) => { calls.push(req.model); return { ok: true, text: '{"decision":"KEEP_WAITING","reason":"fine"}' }; },
    workerRoute: (id) => (id === 'w-1' ? { route: 'alias-x', model: 'model-y' } : null),
  });
  await advanceTicks(t, 2);
  assert.deepEqual(calls, ['alias-x:model-y', 'alias-x:model-y'], 'only the worker with a pin is asked, always its own pin');
  pinned.release();
  assert.equal((await pinned.promise).why, 'timeout');

  // No route row at all: nothing starts, and ten ticks change nothing.
  const unrouted = parkedWaiter({
    ids: ['w-3'], mode: 'on',
    callModel: async () => { calls.push('unexpected'); return { ok: true, text: '{"decision":"KEEP_WAITING"}' }; },
    workerRoute: () => null,
  });
  await advanceTicks(t, 10);
  assert.deepEqual(calls, ['alias-x:model-y', 'alias-x:model-y'], '0 calls after 10 ticks for a worker with no route row');
  assert.equal(obs.waiterCount(), 1, 'the wait itself stays parked');
  unrouted.release();
  assert.equal((await unrouted.promise).why, 'timeout');

  // mode 'off' starts nothing either.
  const off = parkedWaiter({
    ids: ['w-4'], mode: 'off',
    callModel: async () => { calls.push('off'); return { ok: true, text: '{"decision":"KEEP_WAITING"}' }; },
  });
  await advanceTicks(t, 3);
  assert.deepEqual(calls, ['alias-x:model-y', 'alias-x:model-y']);
  off.release();
  await off.promise;
  assert.equal(watcher._resetForTests(), 0);
});

test('silent runs one tick in ten, records every decision, and never wakes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const handle = parkedWaiter({
    ids: ['w-1'],
    mode: 'silent',
    callModel: async () => { calls += 1; return { ok: true, text: '{"decision":"WAKE_LEAD","reason":"looks stuck"}' }; },
  });
  await advanceTicks(t, 30);
  assert.equal(calls, 3, 'exactly one call per WATCH_SILENT_EVERY ticks');
  assert.equal(obs.waiterCount(), 1, 'silent never wakes the waiter');
  handle.release();
  const result = await handle.promise;
  assert.equal(result.why, 'timeout', 'the wake that ended the wait is the code release, not the watcher');
  assert.equal(result.decisions.length, 3);
  for (const decision of result.decisions) {
    assert.equal(decision.silent, true);
    assert.equal(decision.decision, 'WAKE_LEAD');
    assert.equal(decision.worker_id, 'w-1');
    assert.equal(decision.reason, 'looks stuck');
    assert.ok(Number.isFinite(decision.at));
  }
  assert.equal(watcher._resetForTests(), 0);
});

test('meta: 50 parked waiters bound calls at WATCH_MAX_CONCURRENT_CALLS, wake in their own tick, and leave no timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  watcher._resetForTests();
  const ids = Array.from({ length: 50 }, (_, i) => `w-${i}`);
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const handles = ids.map((id) => parkedWaiter({
      ids: [id],
      mode: 'on',
      callModel: async () => {
        calls += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20000)); // the model answers 20 s later
        inFlight -= 1;
        return { ok: true, text: '{"decision":"KEEP_WAITING","reason":"progressing"}' };
      },
    }));
    await advanceTicks(t, 3);
    assert.ok(calls > 0, 'the ticks did run');
    assert.ok(maxInFlight <= watcher.WATCH_MAX_CONCURRENT_CALLS, `at most ${watcher.WATCH_MAX_CONCURRENT_CALLS} calls in flight, saw ${maxInFlight}`);
    assert.equal(obs.waiterCount(), 50, 'no waiter resolved on its own');

    // Every code wake still resolves in its own tick: no clock advance between publish and settle.
    const settled = new Array(50).fill(null);
    const promises = handles.map((handle, index) => handle.promise.then((result) => { settled[index] = result; return result; }));
    for (const id of ids) terminalPublisher(id)(id, 'terminal', { at_ms: 7 });
    await flush();
    assert.equal(settled.every((entry) => entry && entry.why === 'terminal'), true, 'all 50 resolved without a clock advance');

    const results = await Promise.all(promises);
    assert.equal(results.length, 50);
    assert.equal(obs.waiterCount(), 0);
    assert.equal(watcher._resetForTests(), 0, 'stop() on every finish path: zero live watcher timers');
    await flush();
    assert.deepEqual(unhandled, [], 'no unhandled rejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// ---------------------------------------------------------------------------------------------
// The
// whole-set wait hands its worker ROWS over; the WATCHER's targets are only the non-terminal
// rows, while the WAITER keeps every id, and a target that reads final mid-wait is struck
// at its next tick -- no model call, no decision row, no wake.
// ---------------------------------------------------------------------------------------------

test('a whole-set wait watches only its non-terminal rows -- a consumed terminal row is never asked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const handle = parkedWaiter({
    rows: [
      workerRow('A-terminal', { terminal_status: 'report_ready', terminal_at: '2026-10-10T01:00:00.000Z', consumed_at: '2026-10-10T01:05:00.000Z' }),
      workerRow('B-working'),
    ],
    mode: 'on',
    // A reply of WAKE_LEAD for A is exactly what the old (unfiltered) watcher produced.
    callModel: async (req) => {
      calls.push(req.sessionId);
      return req.sessionId === 'A-terminal'
        ? { ok: true, text: '{"decision":"WAKE_LEAD","reason":"A must be terminal"}' }
        : { ok: true, text: '{"decision":"KEEP_WAITING","reason":"B progresses"}' };
    },
  });
  await advanceTicks(t, 3);

  assert.deepEqual(calls, ['B-working', 'B-working', 'B-working'], 'the terminal row is never asked');
  assert.equal(obs.waiterCount(), 1, 'the wait is still parked: nothing woke on A');
  handle.release();
  const result = await handle.promise;
  assert.equal(result.why, 'timeout', 'the wake that ended the wait is the code release, never A');
  assert.deepEqual(result.decisions.map((d) => d.worker_id), ['B-working', 'B-working', 'B-working']);
  assert.equal(watcher._resetForTests(), 0);
});

test('a terminal row left out of the watcher still wakes the waiter on a new generation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const handle = parkedWaiter({
    rows: [
      workerRow('A-terminal', { terminal_status: 'failed', terminal_at: '2026-10-10T01:00:00.000Z', consumed_at: '2026-10-10T01:05:00.000Z' }),
      workerRow('B-working'),
    ],
    mode: 'on',
    callModel: async (req) => { calls.push(req.sessionId); return { ok: true, text: '{"decision":"KEEP_WAITING","reason":"progressing"}' }; },
  });
  await advanceTicks(t, 1);
  obs.notifyWorkerGeneration('A-terminal', 2); // the finished worker resumed: the WAITER still holds its id
  const result = await handle.promise;

  assert.equal(result.why, 'generation');
  assert.equal(result.workerId, 'A-terminal');
  assert.deepEqual(calls, ['B-working'], 'only the live target was ever asked');
  assert.equal(obs.waiterCount(), 0);
  assert.equal(watcher._resetForTests(), 0);
});

test('the workerIds form is unchanged -- an explicit watchIds shrinks the watcher without the row shape', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const handle = obs.waitForWorkers({
    workerIds: ['A-terminal', 'B-working'],
    watchIds: ['B-working'],
    leadId: null,
    waitMs: 3600000,
    generationById: { 'A-terminal': 1, 'B-working': 1 },
    watchMode: 'on',
    callModel: async (req) => { calls.push(req.sessionId); return { ok: true, text: '{"decision":"KEEP_WAITING","reason":"progressing"}' }; },
    getStatus: () => ({ status: 'working', turns: 3 }),
    readTail: async () => 'tail',
    workerRoute: () => ({ route: 'route-a', model: 'model-b' }),
  });
  await advanceTicks(t, 2);

  assert.deepEqual(calls, ['B-working', 'B-working'], 'only the explicit watchIds target is asked');
  handle.release();
  assert.equal((await handle.promise).why, 'timeout');
  assert.equal(watcher._resetForTests(), 0);
});

test('a target that reads final is struck at its next tick -- no model call, no decision row, no wake', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const statuses = { 'w-live': { status: 'working', turns: 3 }, 'w-done': { status: 'report_ready', turns: 9 } };
  const handle = parkedWaiter({
    rows: [workerRow('w-live'), workerRow('w-done')], // both live at arm time: the strike happens mid-wait
    mode: 'on',
    callModel: async (req) => { calls.push(req.sessionId); return { ok: true, text: '{"decision":"KEEP_WAITING","reason":"progressing"}' }; },
    getStatus: (id) => statuses[id],
  });
  await advanceTicks(t, 3);

  assert.deepEqual(calls, ['w-live', 'w-live', 'w-live'], 'the final target is never asked');
  assert.equal(obs.waiterCount(), 1, 'a struck target never wakes the lead by itself');
  handle.release();
  const result = await handle.promise;
  assert.deepEqual(result.decisions.map((d) => d.worker_id), ['w-live', 'w-live', 'w-live'], 'no decision row is ever recorded for the struck target');
  assert.equal(watcher._resetForTests(), 0);
});

test('when the only target is struck the watcher stops itself (no further ticks)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  let calls = 0;
  const handle = parkedWaiter({
    rows: [workerRow('w-only')],
    mode: 'on',
    callModel: async () => { calls += 1; return { ok: true, text: '{"decision":"KEEP_WAITING","reason":"progressing"}' }; },
    getStatus: () => { reads += 1; return reads === 1 ? { status: 'working', turns: 3 } : { status: 'exited', turns: 5 }; },
  });
  await advanceTicks(t, 5);

  assert.equal(calls, 1, 'only the first (working) tick asked the model');
  assert.equal(reads, 2, 'the final tick struck the target and no later tick read it again');
  assert.equal(obs.waiterCount(), 1, 'the wait itself stays parked: a struck target is not a wake');
  handle.release();
  assert.equal((await handle.promise).why, 'timeout');
  assert.equal(watcher._resetForTests(), 0, 'the watcher stopped itself: no timer outlives its last target');
});

test('a PROVISIONAL report_ready (worker still alive) is not final -- it is never struck', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const handle = parkedWaiter({
    rows: [workerRow('w-prov')],
    mode: 'on',
    callModel: async () => { calls += 1; return { ok: true, text: '{"decision":"KEEP_WAITING","reason":"still working"}' }; },
    // delegate-worker.js marks a report written while the process is alive: isFinalWorkerStatus
    // must keep this worker watched (the report is provisional, not the worker's outcome).
    getStatus: () => ({ status: 'report_ready', report_provisional: true, turns: 4 }),
  });
  await advanceTicks(t, 3);
  assert.equal(calls, 3, 'a provisional report is still watchable: the model is asked every tick');
  assert.equal(obs.waiterCount(), 1);
  handle.release();
  const result = await handle.promise;
  assert.equal(result.why, 'timeout');
  assert.deepEqual(result.decisions.map((d) => d.worker_id), ['w-prov', 'w-prov', 'w-prov']);
  assert.equal(watcher._resetForTests(), 0);
});

test('meta: 50 whole-set waits over 50 terminal-consumed rows + 1 live row make at most one call per tick per wait', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  watcher._resetForTests();
  const callsByWaiter = new Array(50).fill(null).map(() => []);
  const handles = callsByWaiter.map((calls, index) => parkedWaiter({
    rows: [
      workerRow(`term-${index}`, { terminal_status: 'report_ready', terminal_at: '2026-10-10T01:00:00.000Z', consumed_at: '2026-10-10T01:05:00.000Z' }),
      workerRow('live-row'),
    ],
    mode: 'on',
    callModel: async (req) => {
      calls.push(req.sessionId);
      return { ok: true, text: '{"decision":"KEEP_WAITING","reason":"progressing"}' };
    },
  }));
  await advanceTicks(t, 3);

  assert.equal(obs.waiterCount(), 50, 'no waiter resolved on its own');
  const asked = callsByWaiter.flat();
  assert.equal(asked.includes('live-row'), true, 'the live row was asked at least once (the run is not vacuous)');
  assert.equal(asked.some((id) => id !== 'live-row'), false, 'no terminal row is ever asked');
  callsByWaiter.forEach((calls, index) => {
    assert.ok(calls.length <= 3, `waiter ${index} made at most one call per tick, saw ${calls.length}`);
  });
  for (const handle of handles) handle.release();
  await Promise.all(handles.map((handle) => handle.promise));
  assert.equal(watcher._resetForTests(), 0, 'every released waiter left no watcher timer behind');
});

// ---- the wait routes: ?watch= parsing and watcher_decisions out -------------------------------
const sessionsApi = require('../lib/api/sessions');
const { dispatchApi } = require('../lib/api-router');

const RUNTIME_TOKEN = 'watcher-test-token-' + 'b'.repeat(24);
const bearerHeaders = { authorization: `Bearer ${RUNTIME_TOKEN}` };

function fakeReqRes(method, pathname) {
  const req = { method, headers: { ...bearerHeaders }, ctmAuth: { ok: true } };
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

function configureRoutes({ status = { status: 'working', generation: 1 }, rows = [] } = {}) {
  sessionsApi.configure({
    sendJsonResponse: (res, statusCode, payload) => { res.statusCode = statusCode; res.body = payload; },
    readJsonRequestBody: async () => ({}),
    getSession: () => null,
    delegateWorker: {
      getWorkerStatus: () => ({ ...status }),
      resolveParentCtmSessionId: () => ({ parent_ctm_session_id: 'lead-live', parent_resolution: 'live' }),
      markAcknowledged: () => {}, markConsumed: () => {}, markAgentConsumed: () => {},
    },
    oauthProxySupervisor: { extendWorkerToken: async () => {} },
    dbModule: {
      // The route hands the watcher this reader: a row WITH a pin proves the wiring; the
      // response still carries an empty decision list because no tick ran.
      getWorkerSession: () => ({ route_alias: 'route-a', model: 'model-b' }),
      listWorkerSessionsByParent: () => rows,
    },
  });
}

test.before(() => {
  process.env.CTM_TOKEN = RUNTIME_TOKEN;
  // The router is a module-level singleton: register() runs exactly once per process.
  configureRoutes();
  sessionsApi.register();
});

test.after(() => {
  delete process.env.CTM_TOKEN;
});

test('wait routes: ?watch=bogus is 400 watch_invalid on both routes', async () => {
  configureRoutes();
  for (const pathname of ['/api/sessions/ctm-watch/worker-status?wait_ms=60000&watch=bogus', '/api/sessions/workers/wait?lead_agent_session_id=lead-thread&watch=bogus']) {
    const { req, res, url } = fakeReqRes('GET', pathname);
    await dispatchApi(req, res, url);
    assert.equal(res.statusCode, 400, pathname);
    assert.equal(res.body.error, 'watch_invalid', pathname);
  }
});

test('wait routes: a successful wait carries watcher_decisions (empty when no tick ran) and watcher_reason', async () => {
  configureRoutes({ status: { status: 'failed', generation: 1 } });
  const single = fakeReqRes('GET', '/api/sessions/ctm-watch/worker-status?wait_ms=60000&watch=on');
  await dispatchApi(single.req, single.res, single.url);
  assert.equal(single.res.statusCode, 200);
  assert.equal(single.res.body.woke_on, 'terminal');
  assert.deepEqual(single.res.body.watcher_decisions, []);
  assert.equal(single.res.body.watcher_reason, null);

  configureRoutes({ rows: [{ ctm_session_id: 'w-terminal', terminal_status: 'failed', terminal_at: '2026-10-21T00:00:00.000Z', generation: 1 }] });
  const whole = fakeReqRes('GET', '/api/sessions/workers/wait?lead_agent_session_id=lead-thread&wait_ms=60000');
  await dispatchApi(whole.req, whole.res, whole.url);
  assert.equal(whole.res.statusCode, 200);
  assert.equal(whole.res.body.woke_on, 'terminal');
  assert.deepEqual(whole.res.body.watcher_decisions, []);
  assert.equal(whole.res.body.watcher_reason, null);
  assert.equal(watcher._resetForTests(), 0);
});

// The whole-set wait arms its watcher over the non-terminal rows only, and a
// set that is all terminal arms none at all -- the route-level form of the filter. The route
// fixture already hands the watcher a pin (dbModule.getWorkerSession), so a missing pin can never
// be the reason no watcher is armed.
test('a whole-set wait whose rows are ALL terminal-and-consumed arms no watcher and parks', async () => {
  configureRoutes({
    rows: [
      workerRow('w-done', { terminal_status: 'report_ready', terminal_at: '2026-10-10T01:00:00.000Z', consumed_at: '2026-10-10T01:05:00.000Z', acknowledged_at: '2026-10-10T01:06:00.000Z' }),
      // A failed worker is handed over by acknowledgement, not by consumed_at: since
      // consumed_at alone no longer marks a row as delivered.
      workerRow('w-failed', { terminal_status: 'failed', terminal_at: '2026-10-10T02:00:00.000Z', consumed_at: '2026-10-10T02:05:00.000Z', acknowledged_at: '2026-10-10T02:06:00.000Z' }),
    ],
  });
  watcher._resetForTests();
  const made = fakeReqRes('GET', '/api/sessions/workers/wait?lead_agent_session_id=lead-live&wait_ms=540000');
  const handlers = {};
  made.res.on = (event, fn) => { handlers[event] = fn; };
  made.res.writableEnded = false;
  const done = dispatchApi(made.req, made.res, made.url);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(obs.waiterCount(), 1, 'the wait is parked, exactly as with watch mode off');
  assert.equal(watcher._resetForTests(), 0, 'no watcher timer was armed over an all-terminal set');
  handlers.close();
  await done;
  assert.equal(made.res.statusCode, null, 'nothing was sent: no live row and no pending mail');
  assert.equal(obs.waiterCount(), 0);
});

test('a single-id wait on an already-terminal worker answers at once and arms no watcher (regression pin)', async () => {
  configureRoutes({ status: { status: 'report_ready', generation: 1 } });
  watcher._resetForTests();
  const { req, res, url } = fakeReqRes('GET', '/api/sessions/ctm-watch/worker-status?wait_ms=60000');
  await dispatchApi(req, res, url);

  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.woke_on, 'terminal');
  assert.equal(res.body.waited_ms, 0, 'the terminal read answered at once');
  assert.equal(watcher._resetForTests(), 0, 'no watcher was armed for the single-id terminal read');
  assert.equal(obs.waiterCount(), 0);
});

// ---- The tick's ledger attribution ----------------------------------------------

test('each parked worker\'s own tick carries sessionId = that worker\'s ctm_session_id', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const handle = parkedWaiter({
    ids: ['w-1', 'w-2'],
    mode: 'on',
    callModel: async (req) => { calls.push(req); return { ok: true, text: '{"decision":"KEEP_WAITING","reason":"progressing"}' }; },
    workerRoute: (id) => ({ route: `alias-${id}`, model: 'model-y' }),
  });
  await advanceTicks(t, 1);
  assert.equal(calls.length, 2, 'one tick per watched worker');
  assert.deepEqual(calls.map((req) => req.sessionId).sort(), ['w-1', 'w-2'], 'per-worker attribution, never the lead\'s id');
  for (const req of calls) assert.equal(req.model, `alias-${req.sessionId}:model-y`, 'the pin belongs to the same worker the tick is attributed to');
  assert.equal('leadId' in calls[0], false, 'the lead is never the ledger key');
  handle.release();
  assert.equal((await handle.promise).why, 'timeout');
  assert.equal(watcher._resetForTests(), 0);
});

test('createWaitWatcherCallModel forwards sessionId to background-llm only when it is a non-empty string', async () => {
  const llmPath = require.resolve('../lib/background-llm');
  const prior = require.cache[llmPath];
  const seen = [];
  require.cache[llmPath] = {
    id: llmPath,
    filename: llmPath,
    loaded: true,
    exports: {
      callBackgroundLlm: async (messages, options) => { seen.push({ messages, options }); return { text: '{"decision":"KEEP_WAITING","reason":"progressing"}' }; },
      extractBackgroundLlmText: (reply) => (typeof reply?.text === 'string' ? reply.text : ''),
    },
  };
  const callModel = obs.createWaitWatcherCallModel();
  const request = (extra) => ({
    feature: watcher.WATCH_FEATURE, model: 'route-a:model-b', system: watcher.WATCH_SYSTEM,
    messages: [{ role: 'user', content: 'hi' }], maxTokens: watcher.WATCH_MAX_TOKENS,
    timeoutMs: watcher.WATCH_TIMEOUT_MS, ...extra,
  });
  try {
    assert.deepEqual(
      await callModel(request({ sessionId: 'w-7' })),
      { ok: true, text: '{"decision":"KEEP_WAITING","reason":"progressing"}' },
    );
    assert.equal(seen[0].options.sessionId, 'w-7', 'the watched worker id reaches the POST body');
    assert.equal(seen[0].options.task, 'lead-wait-watch');
    assert.equal(seen[0].options.model, 'route-a:model-b');
    assert.equal(seen[0].options.env.CTM_BACKGROUND_LLM_FALLBACK_PROVIDER, 'off', 'the last-ditch hop is still off');

    // No sessionId, and an empty one: the key is absent, exactly as before.
    await callModel(request());
    await callModel(request({ sessionId: '' }));
    await callModel(request({ sessionId: null }));
    assert.equal('sessionId' in seen[1].options, false);
    assert.equal('sessionId' in seen[2].options, false);
    assert.equal('sessionId' in seen[3].options, false);

    // The failure shape is untouched: a transport failure is `{ ok: false, error }`, never a throw.
    require.cache[llmPath].exports.callBackgroundLlm = async () => { throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }); };
    assert.deepEqual(await callModel(request({ sessionId: 'w-7' })), { ok: false, error: 'ECONNRESET' });
  } finally {
    if (prior) require.cache[llmPath] = prior;
    else delete require.cache[llmPath];
  }
});

test('parseWatchReply reads the contract regex, and compactWorkerStatus tolerates a missing status', () => {
  assert.deepEqual(watcher.parseWatchReply('{"decision":"WAKE_LEAD","reason":"ask a question"}'), { decision: 'WAKE_LEAD', reason: 'ask a question' });
  assert.deepEqual(watcher.parseWatchReply('prose {"decision" : "KEEP_WAITING"} more'), { decision: 'KEEP_WAITING', reason: '' });
  assert.equal(watcher.parseWatchReply('{"decision":"WAKE"}'), null);
  assert.equal(watcher.parseWatchReply(''), null);
  assert.equal(watcher.parseWatchReply(undefined), null);
  assert.deepEqual(watcher.compactWorkerStatus(null), {
    status: null, turns: null, last_activity_at: null, request_budget: null, advisories: null, repeated_error: null, observation_repeats: null,
  });
});
