'use strict';

// The read pool's two defences against the wake storm.
//
//   A per-op in-flight cap (`resolveSessionFiles: { maxInFlight: 2 }`) enforced at CLASS
//          admission, ghosts counted, perOp truth in getStatus(), and reason 'op_inflight_cap'
//          when a waiter held back only by the cap gives up.
//   The service-class singleflight: a service op that names a coalesceKey runs once while
//          its joiners share the leader's result, and the coalesced-join line names both origins.
//
// The op is driven through a throwaway fake worker (the same pattern
// tests-integration/read-pool-registry.test.js uses for held completions) because a real worker
// cannot be held mid-op on demand. Only the worker script is swapped: every admission decision
// under test is the production client's. The fake worker reports each dispatch with its own
// `op-started` message (the handle ignores unknown message types) so the spec can count what
// physically ran, and `hold: true` parks a request until the spec posts `release-held`.

const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');
// Waits use the shared waitFor, whose only deadline is the file's hang guard
// (tools/wait-for.js hangGuardMsFor) -- the local 5000 ms/10 ms poller is gone.
const { waitFor } = require('../../../tools/wait-for');

const OP = 'resolveSessionFiles';

const FAKE_WORKER_SOURCE = `
'use strict';
const { parentPort } = require('node:worker_threads');
const held = new Map(); // requestId -> { sessionId, payload }
const answer = (requestId, payload) => parentPort.postMessage({
  type: 'response',
  requestId,
  result: {
    files: ['/tmp/' + String(payload.sessionId || 'unknown') + '.jsonl'],
    sessionId: payload.sessionId,
    origin: payload.origin,
  },
});
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'release-held') {
    for (const [requestId, entry] of held) {
      if (msg.sessionId && entry.sessionId !== msg.sessionId) continue;
      held.delete(requestId);
      answer(requestId, entry.payload);
      return;
    }
    return;
  }
  if (msg.type === 'close') {
    parentPort.postMessage({ type: 'closed' });
    parentPort.close();
    return;
  }
  if (msg.type !== 'request') return;
  const payload = msg.payload || {};
  parentPort.postMessage({ type: 'op-started', requestId: msg.requestId, op: msg.op, sessionId: payload.sessionId ?? null });
  if (msg.op === 'ping') {
    setTimeout(() => parentPort.postMessage({ type: 'response', requestId: msg.requestId, result: { pong: true, ts: payload.ts } }), Math.max(0, Number(payload.delayMs) || 0));
    return;
  }
  if (payload.hold === true) {
    held.set(msg.requestId, { sessionId: payload.sessionId, payload });
    return;
  }
  setTimeout(() => answer(msg.requestId, payload), Math.max(0, Number(payload.delayMs) || 0));
});
`;

let tmpDir = '';
let workerPath = '';

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-read-pool-inflight-'));
  workerPath = path.join(tmpDir, 'inflight-worker.js');
  fs.writeFileSync(workerPath, FAKE_WORKER_SOURCE);
});

after(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

function silentLogger(lines = {}) {
  return {
    info: (m) => { (lines.info ||= []).push(String(m)); },
    warn: (m) => { (lines.warn ||= []).push(String(m)); },
    error: (m) => { (lines.error ||= []).push(String(m)); },
    log: (m) => { (lines.log ||= []).push(String(m)); },
  };
}

// A started pool plus an event log of what physically reached/finished at each worker. Listeners
// are (re)attached lazily because a respawn replaces the native Worker object.
async function startHarness({ size = 6, logger } = {}) {
  const pool = createReadPoolClient({
    size,
    workerPath,
    requestTimeoutMs: 10_000,
    closeTimeoutMs: 2000,
    logger: logger || silentLogger(),
  });
  await pool.start();
  const events = [];
  const attached = new Set();
  const attach = () => pool._workers.forEach((handle, index) => {
    const native = handle.worker;
    if (!native || attached.has(native)) return;
    attached.add(native);
    native.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      // requestId is per-worker, so the identity of a live op is (worker, requestId).
      const key = `${index}:${msg.requestId}`;
      if (msg.type === 'op-started') {
        events.push({ type: 'request', key, op: msg.op, sessionId: msg.sessionId, workerIndex: index });
      } else if (msg.type === 'response') {
        events.push({ type: 'response', key, op: null, workerIndex: index });
      }
    });
  });
  // Attach before any request can be dispatched: the completion of a fast op would otherwise
  // outrun a lazily attached listener. Re-attach on every read too, since a respawn swaps the
  // native Worker object.
  attach();
  const withAttach = (fn) => { attach(); return fn(); };
  return {
    pool,
    events: () => withAttach(() => events.slice()),
    arrivals: (op = OP) => withAttach(() => events.filter((e) => e.type === 'request' && e.op === op)),
    responses: (op = OP) => withAttach(() => {
      const keys = new Set(events.filter((e) => e.type === 'request' && e.op === op).map((e) => e.key));
      return events.filter((e) => e.type === 'response' && keys.has(e.key));
    }),
    // Peak physical concurrency of one op, from the interleaved event log.
    maxConcurrent: (op = OP) => withAttach(() => {
      const live = new Set();
      let max = 0;
      for (const event of events) {
        if (event.type === 'request' && event.op === op) live.add(event.key);
        else if (event.type === 'response') live.delete(event.key);
        max = Math.max(max, live.size);
      }
      return max;
    }),
    release(sessionId) {
      attach();
      for (const handle of pool._workers) handle.worker?.postMessage({ type: 'release-held', sessionId });
    },
    async close() {
      await pool.close();
    },
  };
}

// A rejection the spec may never await (a request still held at close()) must not surface as an
// unhandled rejection; every awaiting caller still observes the rejection itself.
function resolveRequest(pool, sessionId, options = {}) {
  const promise = pool.request(OP, {
    dbPath: '/tmp/ctm-read-pool-inflight.db',
    sessionId,
    projectEntry: '/tmp/project',
    hold: options.hold === true,
    origin: options.origin || 'test',
  }, {
    coalesceKey: `resolveSessionFiles:${sessionId}`,
    timeoutMs: 8000,
    ...options.request,
  });
  promise.catch(() => {});
  return promise;
}

test('the registry declares the cap on resolveSessionFiles only', () => {
  assert.equal(READ_POOL_OPS[OP].class, 'service');
  assert.equal(READ_POOL_OPS[OP].maxInFlight, 2);
  const capped = Object.entries(READ_POOL_OPS)
    .filter(([, declaration]) => declaration.maxInFlight !== undefined)
    .map(([op]) => op);
  assert.deepEqual(capped, [OP], 'every other op stays unlimited');
});

test('9 concurrent resolves for 9 sessions keep at most 2 in flight and all complete', async () => {
  const harness = await startHarness({ size: 6 });
  const { pool } = harness;
  try {
    const sessions = Array.from({ length: 9 }, (_, i) => `inflight-s${i}`);
    const promises = sessions.map((sessionId) => resolveRequest(pool, sessionId, { hold: true }));
    await waitFor(() => harness.arrivals().length >= 2, {
      intervalMs: 10, label: 'two resolves reached the workers',
    });
    // "nothing else was admitted" is proved by the pool's own bookkeeping, not by an elapsed
    // window -- admission is decided synchronously in request(), so exactly two sit in flight and
    // the other seven are parked in the service queue, where no release can dispatch them early.
    assert.equal(harness.arrivals().length, 2, 'the cap admitted no third request');
    assert.equal(pool._waitersByClass.service.filter((waiter) => waiter.op === OP).length, 7,
      'the remaining seven requests wait in the service queue instead of being dispatched');
    assert.deepEqual(pool.getStatus().perOp[OP], { inFlight: 2, maxInFlight: 2 });

    // Release one at a time, waiting for each arrival first: a release only lands once its
    // request is physically on a worker, so this proves one release admits exactly one successor.
    for (const [index, sessionId] of sessions.entries()) {
      await waitFor(() => harness.arrivals().some((arrival) => arrival.sessionId === sessionId), {
        intervalMs: 10, label: `${sessionId} was admitted`,
      });
      assert.ok(harness.arrivals().length <= index + 2,
        `arrivals ${harness.arrivals().length} exceed released ${index} + cap 2`);
      assert.ok(harness.maxConcurrent() <= 2, `max concurrent ${harness.maxConcurrent()} exceeds the declared cap`);
      harness.release(sessionId);
    }
    const results = await Promise.all(promises);
    assert.equal(harness.arrivals().length, 9, 'every session ran its own worker op');
    assert.equal(harness.maxConcurrent(), 2, 'never more than two in flight at once');
    assert.deepEqual(results.map((result) => result.sessionId), sessions);
    assert.deepEqual(pool.getStatus().perOp[OP], { inFlight: 0, maxInFlight: 2 });
  } finally {
    await harness.close();
  }
});

test('9 concurrent resolves for one session with a coalesceKey run the worker op once', async () => {
  const harness = await startHarness({ size: 6 });
  const { pool } = harness;
  try {
    const promises = Array.from({ length: 9 }, (_, i) => resolveRequest(pool, 'coalesce-s1', {
      hold: true,
      origin: i === 0 ? 'prompt-nudge:stale-index' : 'codex-link:restore',
    }));
    // The leader-or-joiner decision is synchronous inside request() (the singleflight
    // lookup and singleflightHits++ run before the first await, lib/read-pool-client.js:832-835),
    // so all eight joiners have already coalesced here -- there is no elapsed window to wait out.
    assert.equal(pool.getStatus().singleflightHits, 8, 'eight joiners coalesced before the first await');
    assert.equal(pool._singleflight.size, 1, 'one flight holds the leader and its eight joiners');
    await waitFor(() => harness.arrivals().length >= 1, { intervalMs: 10, label: 'the leader dispatched' });
    assert.equal(harness.arrivals().length, 1, 'the joiners share the leader execution');
    harness.release('coalesce-s1');
    const results = await Promise.all(promises);
    assert.equal(harness.arrivals().length, 1, 'still exactly one worker execution');
    for (const result of results) {
      assert.equal(result.sessionId, 'coalesce-s1');
      assert.deepEqual(result.files, ['/tmp/coalesce-s1.jsonl']);
    }
    assert.equal(results[0], results[8], 'joiners resolve with the leader result');
    assert.equal(pool.getStatus().perOp[OP].inFlight, 0);
  } finally {
    await harness.close();
  }
});

test('a service request without a coalesceKey is still not shared', async () => {
  const harness = await startHarness({ size: 6 });
  const { pool } = harness;
  try {
    const bare = () => pool.request(OP, { dbPath: '/tmp/x.db', sessionId: 'no-key-s1' }, { timeoutMs: 8000 });
    const results = await Promise.all([bare(), bare()]);
    assert.equal(harness.arrivals().length, 2, 'no coalesceKey means no coalescing');
    assert.equal(pool.getStatus().singleflightHits, 0);
    assert.deepEqual(results.map((result) => result.sessionId), ['no-key-s1', 'no-key-s1']);
  } finally {
    await harness.close();
  }
});

test('callers that differ only in requireAvailable or projectEntry never coalesce', async () => {
  const harness = await startHarness({ size: 6 });
  const { pool } = harness;
  try {
    // The server-side key is `resolveSessionFiles:<sid>:<required|optional>:<projectEntry>`
    // precisely so the two inputs that change the worker's answer split the flight.
    const calls = [
      ['resolveSessionFiles:split-s1:optional:/tmp/project', 'prompt-nudge:stale-index'],
      ['resolveSessionFiles:split-s1:required:/tmp/project', 'truncate-target'],
      ['resolveSessionFiles:split-s1:optional:/tmp/other-project', 'conversation-timeline'],
    ].map(([coalesceKey, origin]) => {
      const promise = pool.request(OP, {
        dbPath: '/tmp/x.db', sessionId: 'split-s1', projectEntry: '/tmp/project', origin,
      }, { coalesceKey, timeoutMs: 8000 });
      promise.catch(() => {});
      return promise;
    });
    const results = await Promise.all(calls);
    assert.equal(results.length, 3);
    assert.equal(harness.arrivals().length, 3, 'three separate worker executions');
    assert.equal(pool.getStatus().singleflightHits, 0, 'nothing was shared');
  } finally {
    await harness.close();
  }
});

test('interactive reads are never refused or delayed by a saturated op cap', async () => {
  const harness = await startHarness({ size: 6 });
  const { pool } = harness;
  try {
    const held = [resolveRequest(pool, 'sat-a', { hold: true }), resolveRequest(pool, 'sat-b', { hold: true })];
    await waitFor(() => harness.arrivals().length >= 2, {
      intervalMs: 10, label: 'both service resolves are in flight',
    });
    assert.equal(harness.arrivals().length, 2, 'both service resolves are in flight');
    const interactive = await pool.request('ping', { ts: 42, delayMs: 5 }, { timeoutMs: 5000 });
    assert.equal(interactive.ts, 42);
    // The interactive read completed while both capped resolves were still un-released.
    assert.equal(harness.responses().length, 0, 'the capped op was still running');
    const status = pool.getStatus();
    assert.equal(status.queueFull.interactive, 0);
    assert.equal(status.classWaiting.interactive, 0);
    assert.equal(status.perOp[OP].inFlight, 2);
    assert.equal(status.lastRefusals.some((refusal) => refusal.requestClass === 'interactive'), false,
      'no interactive refusal was recorded');
    harness.release('sat-a');
    harness.release('sat-b');
    await Promise.all(held);
  } finally {
    await harness.close();
  }
});

test('a capped waiter refused at its deadline records reason op_inflight_cap', async () => {
  const harness = await startHarness({ size: 6 });
  const { pool } = harness;
  try {
    const held = [resolveRequest(pool, 'cap-a', { hold: true }), resolveRequest(pool, 'cap-b', { hold: true })];
    await waitFor(() => harness.arrivals().length >= 2, { intervalMs: 10, label: 'the cap is saturated' });
    assert.deepEqual(pool.getStatus().perOp[OP], { inFlight: 2, maxInFlight: 2 });

    const blocked = resolveRequest(pool, 'cap-c', { hold: true, request: { timeoutMs: 150 } });
    await assert.rejects(blocked, (error) => {
      assert.equal(error.code, 'CTM_READ_POOL_SLOT_TIMEOUT');
      return true;
    });
    const refusal = pool.getStatus().lastRefusals.at(-1);
    assert.equal(refusal.reason, 'op_inflight_cap');
    assert.equal(refusal.op, OP);
    assert.equal(refusal.requestClass, 'service');
    assert.equal(harness.arrivals().some((arrival) => arrival.sessionId === 'cap-c'), false,
      'the refused request never reached a worker');

    harness.release('cap-a');
    harness.release('cap-b');
    await Promise.all(held);
    assert.deepEqual(pool.getStatus().perOp[OP], { inFlight: 0, maxInFlight: 2 });
  } finally {
    await harness.close();
  }
});

test('a ghost keeps its op count until the worker answers', async () => {
  const harness = await startHarness({ size: 6 });
  const { pool } = harness;
  try {
    const ghost = resolveRequest(pool, 'ghost-a', { hold: true, request: { timeoutMs: 120 } });
    await assert.rejects(ghost, (error) => error.code === 'CTM_READ_POOL_REQUEST_EXPIRED');
    await waitFor(() => harness.arrivals().length >= 1, { intervalMs: 10, label: 'the ghost reached a worker' });
    assert.deepEqual(pool.getStatus().perOp[OP], { inFlight: 1, maxInFlight: 2 },
      'the orphaned occupancy still counts against the cap');
    // A successor may take the second slot, but never a third while the ghost is unresolved.
    const second = resolveRequest(pool, 'ghost-b', { hold: true });
    await waitFor(() => harness.arrivals().length >= 2, { intervalMs: 10, label: 'the successor took the second slot' });
    await assert.rejects(resolveRequest(pool, 'ghost-c', { hold: true, request: { timeoutMs: 150 } }),
      (error) => error.code === 'CTM_READ_POOL_SLOT_TIMEOUT');
    assert.deepEqual(pool.getStatus().perOp[OP], { inFlight: 2, maxInFlight: 2 });
    harness.release('ghost-a');
    await waitFor(() => pool.getStatus().perOp[OP].inFlight === 1, {
      intervalMs: 10, label: 'the late answer released the ghost slot',
    });
    harness.release('ghost-b');
    await second;
    assert.deepEqual(pool.getStatus().perOp[OP], { inFlight: 0, maxInFlight: 2 });
  } finally {
    await harness.close();
  }
});

test('the coalesced line names the leader and joiner origins once per 10 s', async () => {
  const lines = {};
  const harness = await startHarness({ size: 6, logger: silentLogger(lines) });
  const { pool } = harness;
  try {
    const fanOut = () => Promise.all(Array.from({ length: 6 }, (_, i) => resolveRequest(pool, 'log-s1', {
      origin: i === 0 ? 'prompt-nudge:stale-index' : 'codex-link:restore',
    })));
    await fanOut();
    await fanOut();
    const coalesced = (lines.info || []).filter((line) => line.includes('[read-pool] coalesced'));
    assert.equal(coalesced.length, 1, `one line per key per 10 s window, got ${JSON.stringify(coalesced)}`);
    assert.match(coalesced[0], /^\[read-pool\] coalesced op=resolveSessionFiles key=\S+ leaderOrigin=prompt-nudge:stale-index joinerOrigin=codex-link:restore$/);
    assert.equal(pool.getStatus().singleflightHits, 10, '5 joiners per fan-out');
    assert.equal(harness.arrivals().length, 2, 'one worker execution per fan-out');
  } finally {
    await harness.close();
  }
});

test('Wiring: server.js passes origin + coalesceKey and gives the standup summary its own breaker', () => {
  // The 'prompt-nudge:stale-index' call site moved with apiSessionMessages into
  // lib/api/session-messages.js; read server.js plus that module (deps prefix stripped) as one text.
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n'
    + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js')))
      .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/");
  const start = server.indexOf('async function _resolveAllSessionFilesOffThread(');
  assert.ok(start >= 0, '_resolveAllSessionFilesOffThread found');
  const body = server.slice(start, server.indexOf('\n}\n', start));
  assert.match(body, /origin: String\(origin \|\| 'unknown'\)\.slice\(0, 48\)/, 'payload carries a bounded origin');
  assert.match(body, /coalesceKey: `resolveSessionFiles:\$\{sessionId\}:\$\{requireAvailable \? 'required' : 'optional'\}:\$\{String\(projectEntry \|\| ''\)\}`/);
  for (const origin of ['remote-submission', 'conversation-timeline', 'prompt-nudge:stale-index', 'prompt-nudge:empty-index', 'truncate-target']) {
    assert.ok(server.includes(origin), `origin ${origin} present at a call site`);
  }
  const linker = fs.readFileSync(path.join(__dirname, '..', 'lib', 'codex-restore-linker.js'), 'utf8');
  assert.match(linker, /origin: `codex-link:\$\{String\(source \|\| 'unknown'\)\.slice\(0, 32\)\}`/);
  assert.match(linker, /coalesceKey: `resolveSessionFiles:\$\{ctmSessionId\}:codex-link`/);
  assert.ok((server.match(/_sessionTimelineSummaryBreaker/g) || []).length >= 2,
    'the standup timeline summary has its own breaker instance and uses it');
  const standup = server.slice(server.indexOf('async function _timelineSummaryForStandup('));
  assert.match(standup.slice(0, 2000), /breaker: _sessionTimelineSummaryBreaker/);
});
