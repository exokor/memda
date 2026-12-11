'use strict';

// The box-replica WORKER THREAD's cadence and per-round target refresh, unit tier. A `worker_threads`
// Worker is in-process: it spawns no child process and this file binds no socket (its dial target is a
// loopback port with no listener, refused at once — loopback is never firewalled), so the file classifies
// as unit and runs well under 60 s.
//
// The regression this file pins: `workers/box-replica-worker.js` `unref()`d its own interval, so the
// worker's event loop drained and the thread exited with code 0 after ONE round — the client only logged
// non-zero exits, so the stop was invisible and no `[box-replica]` line appeared for hours. The loop must
// keep the thread alive between rounds.
//
// It also pins the per-round target refresh: the target is re-resolved per round from the MAIN thread. The
// real worker asks for a fresh target (`{type:'need_target'}`) before each round; the client answers
// `{type:'target', target}`, and the NEXT round dials the refreshed address (a boot-time outage heals
// without a restart).
//
// The dial itself (the pinned peer transport) is covered by tests/box-replica-transport.test.js; here the
// worker dials a refused loopback origin, so each round completes as a clean `dial_failed` pass. That is
// the cadence under test, not the coordinator. Synthetic data only; the temp dir is removed in `after`.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
const { ensureDbIdentity } = require('@memda/shared/db-identity');
const { waitFor } = require('../../../tools/wait-for');

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'box-replica-worker.js');
// Loopback, nothing listening: the dial is refused immediately (the kernel RSTs; loopback is never
// firewalled), so the pass reports `dial_failed` fast and the cadence runs at the interval.
const REFUSED_ORIGIN = 'http://127.0.0.1:1';

let dataDir = '';

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'box-replica-loop-'));
  // A small real source DB so the pass opens it and reaches the dial.
  const db = new Database(path.join(dataDir, 'core.db'));
  try {
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run('x');
    ensureDbIdentity(db, { dbName: 'core.db', boxUuid: 'box-uuid-loop', nowMs: 1_700_000_000_000 });
  } finally {
    db.close();
  }
});

after(() => {
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A synthetic target object (the shape `lib/box-replica-client.js` `_plainTarget` produces). */
function target(url) {
  return {
    url,
    candidates: [{ kind: 'row', url }],
    row: null,
    token: 'pool-token',
    peerId: 'box-1',
    boxUuid: 'box-uuid-loop',
    instanceId: 'box-1',
  };
}

test('the real worker keeps running across rounds (it must not exit after round 1)', async () => {
  const { Worker } = require('node:worker_threads');
  const passes = [];
  const exits = [];
  const worker = new Worker(WORKER_PATH, {
    workerData: { dataDir, dbs: ['core.db'], intervalMs: 50, target: target(REFUSED_ORIGIN) },
    env: { ...process.env },
  });
  worker.on('message', (message) => { if (message && message.type === 'pass') passes.push(message); });
  worker.on('exit', (code) => exits.push(code));

  try {
    // A causal barrier, never a sleep: resolve as soon as a 2nd round lands (or the worker exits). The
    // helper carries this file's own hang guard (27 s at unit tier), so a genuinely stuck worker still
    // fails rather than hanging.
    await waitFor(() => passes.length >= 2 || exits.length > 0);
    assert.equal(exits.length, 0, 'the worker did NOT exit between rounds');
    assert.ok(passes.length >= 2, `>= 2 rounds posted (saw ${passes.length})`);
    assert.equal(passes[0].dbName, 'core.db');
    assert.equal(passes[0].outcome, 'failed', 'the refused dial is reported as a failed pass');
    assert.equal(passes[0].errorCode, 'dial_failed');
    assert.equal(typeof passes[0].errorCause, 'string', 'the pass message carries the cause field');
  } finally {
    await worker.terminate();
  }
});

test('the loop must NOT unref its own interval (an unref’d interval drains the worker)', async () => {
  const { runBoxReplicaLoop } = require('../workers/box-replica-worker');
  let unrefCalled = false;
  const fakeTimer = { unref() { unrefCalled = true; return this; }, clearInterval() {} };
  await runBoxReplicaLoop({
    dataDir,
    dbs: ['core.db'],
    target: target(REFUSED_ORIGIN),
    intervalMs: 20,
    setIntervalFn: () => fakeTimer,
    createTransport: () => ({ begin: async () => ({ slot: 'refused', error_code: 'x' }), groups: async () => ({}), pages: async () => ({}), commit: async () => ({}) }),
  });
  assert.equal(unrefCalled, false, 'the loop keeps the worker alive between rounds');
});

test('a target change between rounds is used by the next round', async () => {
  // Drive the loop directly (no thread): `getTarget` is the seam the real worker wires to its mailbox.
  // A controllable interval lets us fire rounds by hand, so the test never waits a real second. Each
  // round re-resolves the target and must build its transport from the FRESH url.
  const { runBoxReplicaLoop } = require('../workers/box-replica-worker');
  const built = [];
  let capturedTick = null;
  let n = 0;
  const sources = [`${REFUSED_ORIGIN}#a`, `${REFUSED_ORIGIN}#b`, `${REFUSED_ORIGIN}#c`];
  const transport = () => ({ begin: async () => ({ slot: 'refused', error_code: 'x' }), groups: async () => ({}), pages: async () => ({}), commit: async () => ({}) });

  await runBoxReplicaLoop({
    dataDir,
    dbs: ['core.db'],
    target: target(sources[0]),
    intervalMs: 20,
    setIntervalFn: (fn) => { capturedTick = fn; return { unref() {}, clearInterval() {} }; },
    getTarget: () => { n += 1; return target(sources[Math.min(n, sources.length - 1)]); },
    createTransport: (options) => { built.push(options.candidates[0].url); return transport(); },
  });
  assert.equal(built.length, 1, 'the immediate round built one transport');
  assert.equal(built[0], sources[1], 'round 1 used the target re-resolved at its start');

  await capturedTick(); // the interval fires round 2
  assert.equal(built.length, 2);
  assert.notEqual(built[1], built[0], 'round 2 dialled a DIFFERENT (refreshed) target');
  assert.equal(built[1], sources[2]);
});

// A Worker stand-in (the scheduler's `WorkerClass` seam): records construction and exposes the
// message/exit handlers the client registers, so the outcome-ring and pass-line paths run in-process.
function spyWorkerFactory(ref) {
  return class SpyWorker {
    constructor() { ref.count = (ref.count || 0) + 1; ref.handlers = {}; ref.instance = this; }
    on(event, fn) { (ref.handlers[event] = ref.handlers[event] || []).push(fn); return this; }
    unref() { ref.unrefd = true; }
    terminate() { ref.terminated = true; }
    postMessage(message) { (ref.posted = ref.posted || []).push(message); return this; }
  };
}

/** Drive ONE client instance with a scripted sequence of worker pass messages. */
function driveClientPasses(options = {}) {
  const { startBoxReplica } = require('../lib/box-replica-client');
  const ref = {};
  const logs = [];
  const handle = startBoxReplica({
    dataDir: '/tmp/data',
    dbs: ['core.db'],
    intervalMs: 1234,
    gate: () => ({ run: true, reason: 'ok', coordinatorId: 'coord-1' }),
    getTarget: () => ({ url: 'http://coord', token: 'tok', peerId: 'me' }),
    WorkerClass: spyWorkerFactory(ref),
    log: (line) => logs.push(line),
    ...options,
  });
  const emit = (message) => { for (const fn of ref.handlers.message || []) fn(message); };
  const skip = (at) => emit({
    type: 'pass', dbName: 'core.db', outcome: 'failed', pagesSent: 0, bytesSent: 0, snapshotSha: null,
    errorCode: 'no_lan_path', at, state: { outcome: 'failed', error_code: 'no_lan_path' },
  });
  const lanPass = (at) => emit({
    type: 'pass', dbName: 'core.db', outcome: 'applied', pagesSent: 2, bytesSent: 20,
    snapshotSha: 'a'.repeat(64), errorCode: '', at,
  });
  return { handle, logs, ref, emit, skip, lanPass };
}

test('a no-LAN-path pass is recorded skipped/no_lan_path and the skip line is logged once on entry, once on exit', () => {
  const { handle, logs, skip, lanPass } = driveClientPasses();
  skip(1);
  skip(2);
  const ring = handle.lastOutcomes();
  assert.deepEqual(ring.map((entry) => entry.outcome), ['skipped', 'skipped'], 'a no-LAN-path pass is a SKIP, not a failure');
  assert.equal(ring[0].reason, 'no_lan_path', 'the ring names the reason');
  assert.equal(ring[0].errorCode, 'no_lan_path', 'the closed error code rides along');
  assert.equal(ring[0].pagesSent, 0, 'no pages were sent');
  assert.equal(
    logs.filter((line) => line === '[box-replica] pass skipped reason=no_lan_path coordinator=coord-1').length, 1,
    'the skip line is logged ONCE on entry, not every pass',
  );
  assert.equal(logs.filter((line) => line === '[box-replica] lan path back').length, 0, 'no exit line while it is still skipping');

  // A LAN pass runs again: the exit line once, then the ordinary per-pass line.
  lanPass(3);
  assert.deepEqual(handle.lastOutcomes().map((entry) => entry.outcome), ['skipped', 'skipped', 'applied']);
  assert.equal(logs.filter((line) => line === '[box-replica] lan path back').length, 1, 'the exit line is logged once');
  assert.ok(logs.some((line) => /\[box-replica\] core\.db: applied pages=2 bytes=20/.test(line)), 'the normal pass line still runs');
  assert.equal(logs.filter((line) => /pass skipped reason=no_lan_path/.test(line)).length, 1, 'still exactly one skip line');
});

test('a LAN pass after a skip logs the exit line, and a later skip re-enters — the pair is per episode', () => {
  const { logs, skip, lanPass } = driveClientPasses();
  skip(1);
  lanPass(2);
  skip(3);
  lanPass(4);
  assert.equal(logs.filter((line) => /pass skipped reason=no_lan_path/.test(line)).length, 2, 'one entry line per skip episode');
  assert.equal(logs.filter((line) => line === '[box-replica] lan path back').length, 2, 'one exit line per episode');
  assert.equal(logs.filter((line) => /core\.db: applied/.test(line)).length, 2, 'both LAN passes are still logged per pass');
});

// A RELAY-POLICY refusal (see lib/box-replica-transport.js: the dial was refused BEFORE it sent,
// `errorCode: 'relay_policy_refused'`) is a SKIP, not a failure: the ring records outcome `skipped` with
// the new named reason, and the same once-per-episode entry/exit lines `no_lan_path`/`self_target` use.
test('a relay-policy refusal is recorded skipped/relay_policy_refused — ONE entry line across two passes', () => {
  const { handle, logs, ref, lanPass } = driveClientPasses();
  const emit = (message) => { for (const fn of ref.handlers.message || []) fn(message); };
  const refusal = (at) => emit({
    type: 'pass', dbName: 'core.db', outcome: 'failed', pagesSent: 0, bytesSent: 0, snapshotSha: null,
    errorCode: 'relay_policy_refused', errorCause: 'relay_policy_refused', errorOrigin: 'lan', at,
    state: { outcome: 'failed', error_code: 'relay_policy_refused' },
  });

  refusal(1);
  refusal(2);
  const ring = handle.lastOutcomes();
  assert.deepEqual(ring.map((entry) => entry.outcome), ['skipped', 'skipped'], 'a relay-policy refusal is a SKIP, not a failure');
  assert.equal(ring[0].reason, 'relay_policy_refused', 'the ring names the relay-policy reason');
  assert.equal(ring[0].errorCode, 'relay_policy_refused', 'the closed error code rides along');
  assert.equal(ring[0].pagesSent, 0, 'no pages were sent');
  assert.equal(
    logs.filter((line) => line === '[box-replica] pass skipped reason=relay_policy_refused coordinator=coord-1').length, 1,
    'the skip line is logged ONCE on entry, not every pass',
  );
  assert.equal(logs.filter((line) => line === '[box-replica] relay policy cleared').length, 0, 'no exit line while it is still refusing');

  // A pass runs again: the exit line once, then the ordinary per-pass line.
  lanPass(3);
  assert.deepEqual(handle.lastOutcomes().map((entry) => entry.outcome), ['skipped', 'skipped', 'applied']);
  assert.equal(logs.filter((line) => line === '[box-replica] relay policy cleared').length, 1, 'the exit line names the cleared state');
  assert.ok(logs.some((line) => /core\.db: applied pages=2 bytes=20/.test(line)), 'the normal pass line runs again');
  assert.equal(logs.filter((line) => /pass skipped reason=relay_policy_refused/.test(line)).length, 1, 'still exactly one entry line');
  handle.stop();
});

test('a change from relay_policy_refused to no_lan_path opens the new episode without an exit line', () => {
  const { logs, skip, ref } = driveClientPasses();
  const emit = (message) => { for (const fn of ref.handlers.message || []) fn(message); };
  const refusal = (at) => emit({
    type: 'pass', dbName: 'core.db', outcome: 'failed', pagesSent: 0, bytesSent: 0, snapshotSha: null,
    errorCode: 'relay_policy_refused', errorCause: 'relay_policy_refused', errorOrigin: 'lan', at,
    state: { outcome: 'failed', error_code: 'relay_policy_refused' },
  });

  refusal(1);
  assert.equal(logs.filter((line) => /pass skipped reason=relay_policy_refused/.test(line)).length, 1);
  // The reason CHANGES with no pass in between: the new episode is named, and no exit line claims the
  // relay policy cleared when it did not.
  skip(2);
  assert.equal(logs.filter((line) => /pass skipped reason=no_lan_path/.test(line)).length, 1);
  assert.equal(logs.filter((line) => line === '[box-replica] relay policy cleared').length, 0, 'a reason change is not "the policy cleared"');
  assert.equal(logs.filter((line) => line === '[box-replica] lan path back').length, 0, '…nor "the path is back"');
});

test('an interval tick while a round is still running is skipped, never a second concurrent round', async () => {
  // A first full copy can outlast the interval. Hold round 2 open, fire the interval again, and assert
  // no third round started until round 2 finished.
  const { runBoxReplicaLoop } = require('../workers/box-replica-worker');
  let capturedTick = null;
  let begins = 0;
  let release = null;
  const transport = () => ({
    begin: async () => {
      begins += 1;
      if (begins === 2) await new Promise((resolve) => { release = resolve; });
      return { slot: 'refused', error_code: 'x' };
    },
    groups: async () => ({}), pages: async () => ({}), commit: async () => ({}),
  });

  await runBoxReplicaLoop({
    dataDir,
    dbs: ['core.db'],
    target: target(`${REFUSED_ORIGIN}#a`),
    intervalMs: 20,
    setIntervalFn: (fn) => { capturedTick = fn; return { unref() {}, clearInterval() {} }; },
    createTransport: () => transport(),
  });
  assert.equal(begins, 1, 'the immediate round ran');

  const second = capturedTick();
  await waitFor(() => begins === 2);
  assert.equal(capturedTick(), null, 'a tick during the running round is skipped');
  assert.equal(begins, 2, 'no concurrent round began');

  release();
  await second;
  await capturedTick();
  assert.equal(begins, 3, 'the next tick after the round finished starts the next round');
});

// The PER-PASS GATE over the real thread boundary: the worker asks the main thread for a verdict with
// every `need_target` and this stand-in client answers with `verdicts.shift()` (the last verdict repeats).
// The target carries ONE relay candidate, which the LAN-only transport refuses (`no_lan_path`) without
// dialling or retrying — so a round that really RAN the transport is `failed`/`no_lan_path` (fast and
// deterministic, and this file still binds no socket) while a round GATED OFF is `skipped` with the
// reason. The two are never confusable.
const SCRIPTED_TARGET = {
  url: 'http://relay.invalid',
  candidates: [{ kind: 'relay', url: 'http://relay.invalid' }],
  row: null,
  token: 'pool-token',
  peerId: 'box-1',
  boxUuid: 'box-uuid-loop',
  instanceId: 'box-1',
};

function driveRealWorkerWithVerdicts(verdicts, { dbs = ['core.db'] } = {}) {
  const { Worker } = require('node:worker_threads');
  const passes = [];
  const worker = new Worker(WORKER_PATH, {
    workerData: { dataDir, dbs, intervalMs: 30, target: SCRIPTED_TARGET },
    env: { ...process.env },
  });
  let last = null;
  worker.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'need_target') {
      if (verdicts.length) last = verdicts.shift();
      worker.postMessage({ type: 'target', target: SCRIPTED_TARGET, verdict: last });
      return;
    }
    if (message.type === 'pass') passes.push(message);
  });
  return { passes, stop: () => worker.terminate() };
}

test('a verdict of run:false makes the round a skip: no transport, no dial, one skipped message per db', async () => {
  // The pause is thrown while the loop is already running: every round is gated off, so the box never
  // reaches the transport at all — the pass messages are `skipped`/`paused`, NOT the `failed`/
  // `no_lan_path` a round that really ran produces.
  const { passes, stop } = driveRealWorkerWithVerdicts([{ run: false, reason: 'paused' }]);
  try {
    await waitFor(() => passes.length >= 2);
    assert.equal(passes[0].outcome, 'skipped', 'a gated round is a skip, never a transport failure');
    assert.equal(passes[0].reason, 'paused', 'the reason the client answered with');
    assert.equal(passes[0].errorCode, '', 'no transport error code: nothing was dialled');
    assert.equal(passes[0].pagesSent, 0);
    assert.equal(passes[0].bytesSent, 0, 'not one byte left the box');
    assert.equal(passes[0].dbName, 'core.db');
    assert.equal(typeof passes[0].at, 'number', 'the skip message carries the same fields a pass does');
  } finally {
    await stop();
  }
});

test('a verdict that flips between rounds skips the NEXT round and never aborts the running one', async () => {
  // Round 1 runs (and completes: its message is the transport's own outcome), round 2 is gated off by
  // the budget, round 3 runs again. Nothing is cut short — the verdict is read BETWEEN rounds.
  const { passes, stop } = driveRealWorkerWithVerdicts([
    { run: true, reason: 'ok' },
    { run: false, reason: 'byte_budget' },
    { run: true, reason: 'ok' },
  ]);
  try {
    await waitFor(() => passes.length >= 3);
    assert.deepEqual(
      passes.slice(0, 3).map((message) => `${message.outcome}:${message.errorCode || message.reason}`),
      ['failed:no_lan_path', 'skipped:byte_budget', 'failed:no_lan_path'],
      'run, skip, run — the round before the flip finished normally',
    );
  } finally {
    await stop();
  }
});

test('a runtime pause stops the loop at the next round: the verdict rides with the target, the lines are once per episode', () => {
  const { startBoxReplica } = require('../lib/box-replica-client');
  const ref = {};
  const logs = [];
  let paused = true;
  const handle = startBoxReplica({
    dataDir: '/tmp/data',
    dbs: ['core.db'],
    gate: () => ({ run: true, reason: 'ok', coordinatorId: 'coord-1' }),
    passGate: () => (paused ? { run: false, reason: 'paused' } : { run: true, reason: 'ok' }),
    getTarget: () => ({ url: 'http://coord', token: 'tok', peerId: 'me' }),
    WorkerClass: spyWorkerFactory(ref),
    log: (line) => logs.push(line),
  });
  const emit = (message) => { for (const fn of ref.handlers.message || []) fn(message); };
  const workerSkip = (reason, at) => emit({
    type: 'pass', dbName: 'core.db', outcome: 'skipped', pagesSent: 0, bytesSent: 0, snapshotSha: null,
    reason, errorCode: '', at,
  });

  // The worker asks for the next round while the pause is in force: it is answered run:false.
  emit({ type: 'need_target' });
  assert.equal(ref.posted.length, 1, 'every need_target is answered (the worker waits for it)');
  assert.equal(ref.posted[0].type, 'target');
  assert.deepEqual(ref.posted[0].verdict, { run: false, reason: 'paused' }, 'the gate verdict rides with the target');

  workerSkip('paused', 1);
  workerSkip('paused', 2);
  assert.deepEqual(handle.lastOutcomes().map((entry) => entry.outcome), ['skipped', 'skipped'], 'a gated round is recorded skipped');
  assert.equal(handle.lastOutcomes()[0].reason, 'paused', 'the ring names the reason');
  assert.equal(handle.lastOutcomes()[0].errorCode, '', 'no transport error code rides along');
  assert.equal(logs.filter((line) => line === '[box-replica] passes paused reason=paused').length, 1, 'ONE entry line, not one per pass');
  assert.equal(logs.filter((line) => line === '[box-replica] passes resumed').length, 0, 'no exit line while paused');

  // The owner resumes: the next verdict runs, and the first real pass closes the episode exactly once.
  paused = false;
  emit({ type: 'need_target' });
  assert.deepEqual(ref.posted[1].verdict, { run: true, reason: 'ok' }, 'resumed without a restart');
  emit({ type: 'pass', dbName: 'core.db', outcome: 'applied', pagesSent: 2, bytesSent: 20, snapshotSha: 'a'.repeat(64), errorCode: '', at: 3 });
  assert.equal(logs.filter((line) => line === '[box-replica] passes resumed').length, 1, 'ONE exit line');
  assert.equal(logs.filter((line) => line === '[box-replica] passes paused reason=paused').length, 1, 'still exactly one entry line');
  assert.ok(logs.some((line) => /core\.db: applied pages=2 bytes=20/.test(line)), 'the normal pass line runs again');
  handle.stop();
});

test('a spent byte budget skips the next pass, and the rolling hour lifts it again', () => {
  const { startBoxReplica } = require('../lib/box-replica-client');
  const ref = {};
  const logs = [];
  let now = 1_700_000_000_000;
  const handle = startBoxReplica({
    dataDir: '/tmp/data',
    dbs: ['core.db'],
    gate: () => ({ run: true, reason: 'ok', coordinatorId: 'coord-1' }),
    passGate: () => ({ run: true, reason: 'ok' }),
    getTarget: () => ({ url: 'http://coord', token: 'tok', peerId: 'me' }),
    byteBudgetBytes: 100,
    nowMs: () => now,
    WorkerClass: spyWorkerFactory(ref),
    log: (line) => logs.push(line),
  });
  const emit = (message) => { for (const fn of ref.handlers.message || []) fn(message); };
  const pass = (bytes, at) => emit({
    type: 'pass', dbName: 'core.db', outcome: 'applied', pagesSent: 1, bytesSent: bytes,
    snapshotSha: 'a'.repeat(64), errorCode: '', at,
  });

  // 120 bytes in one pass: over the 100-byte budget, so the NEXT pass is refused before it starts.
  pass(120, now);
  emit({ type: 'need_target' });
  assert.deepEqual(ref.posted[0].verdict, { run: false, reason: 'byte_budget' }, 'a spent budget skips the pass before it starts');

  emit({ type: 'pass', dbName: 'core.db', outcome: 'skipped', pagesSent: 0, bytesSent: 0, snapshotSha: null, reason: 'byte_budget', errorCode: '', at: now });
  assert.equal(handle.lastOutcomes().at(-1).outcome, 'skipped');
  assert.equal(handle.lastOutcomes().at(-1).reason, 'byte_budget');
  assert.equal(logs.filter((line) => line === '[box-replica] passes paused reason=byte_budget').length, 1, 'ONE entry line');
  // A skipped pass reports 0 bytes, so the skip itself never extends the window.
  emit({ type: 'need_target' });
  assert.deepEqual(ref.posted[1].verdict, { run: false, reason: 'byte_budget' }, 'the skip adds no bytes, so the budget is still spent');

  // An hour later the spent bytes are outside the rolling window: the pass runs again.
  now += 61 * 60 * 1000;
  emit({ type: 'need_target' });
  assert.deepEqual(ref.posted[2].verdict, { run: true, reason: 'ok' }, 'the window rolled the old bytes off');
  pass(1, now);
  assert.equal(logs.filter((line) => line === '[box-replica] passes resumed').length, 1, 'ONE exit line');
  assert.ok(logs.some((line) => /core\.db: applied pages=1 bytes=1/.test(line)), 'the pass line runs again');
  handle.stop();
});

test('a skip reason that changes opens the new episode without an exit line, and one exit closes it', () => {
  const { logs, ref, skip, lanPass } = driveClientPasses();
  const emit = (message) => { for (const fn of ref.handlers.message || []) fn(message); };
  const pausedSkip = (at) => emit({
    type: 'pass', dbName: 'core.db', outcome: 'skipped', pagesSent: 0, bytesSent: 0, snapshotSha: null,
    reason: 'paused', errorCode: '', at,
  });

  skip(1);
  assert.equal(logs.filter((line) => /pass skipped reason=no_lan_path/.test(line)).length, 1);
  // The reason CHANGES with no pass in between: the new episode is named, and no line claims a path came
  // back that never ran.
  pausedSkip(2);
  assert.equal(logs.filter((line) => line === '[box-replica] passes paused reason=paused').length, 1);
  assert.equal(logs.filter((line) => line === '[box-replica] lan path back').length, 0, 'a reason change is not "the path is back"');
  assert.equal(logs.filter((line) => line === '[box-replica] passes resumed').length, 0);
  // …and the exit line names the reason that was actually in force when passes ran again.
  lanPass(3);
  assert.equal(logs.filter((line) => line === '[box-replica] passes resumed').length, 1);
  assert.equal(logs.filter((line) => line === '[box-replica] lan path back').length, 0);
  assert.equal(logs.filter((line) => line === '[box-replica] passes paused reason=paused').length, 1);
});

// ---------------------------------------------------------------------------------------------
// The SELF-TARGET guard on the MAIN thread. A target that IS this box must be refused
// before its round starts, in the same shape and with the same once-per-episode lines as `no_lan_path`:
// this box must never push its own database back to itself, and never through its own metered relay
// origin. Two shapes, both refused: the resolved ROW is this box's own row, and every remaining
// candidate is one of this box's own relay/alias origins.
const OWN_RELAY = 'https://box-a.ourrelay.example.test';
/** A client whose target the test can re-point between rounds, plus the recorded log lines. */
function selfTargetClient(ref, logs, getTarget) {
  const { startBoxReplica } = require('../lib/box-replica-client');
  const handle = startBoxReplica({
    dataDir: '/tmp/data',
    dbs: ['core.db'],
    intervalMs: 1234,
    gate: () => ({ run: true, reason: 'ok', coordinatorId: 'coord-1' }),
    passGate: () => ({ run: true, reason: 'ok' }),
    getTarget,
    selfId: () => 'box-1',
    selfOrigins: () => [OWN_RELAY],
    WorkerClass: spyWorkerFactory(ref),
    log: (line) => logs.push(line),
  });
  const emit = (message) => { for (const fn of ref.handlers.message || []) fn(message); };
  const workerSkip = (reason, at) => emit({
    type: 'pass', dbName: 'core.db', outcome: 'skipped', pagesSent: 0, bytesSent: 0, snapshotSha: null,
    reason, errorCode: '', at,
  });
  const lanPass = (at) => emit({
    type: 'pass', dbName: 'core.db', outcome: 'applied', pagesSent: 2, bytesSent: 20,
    snapshotSha: 'a'.repeat(64), errorCode: '', at,
  });
  return { handle, emit, workerSkip, lanPass };
}

test('a target whose ROW is this box is refused self_target — one entry line, one exit line', () => {
  const ref = {};
  const logs = [];
  // The coordinator row IS this box's own row (its instanceId is ours): whatever address it offers, the
  // round would be this box uploading to itself.
  const target = {
    url: 'https://192.0.2.10:3556',
    candidates: [{ kind: 'lan', url: 'https://192.0.2.10:3556' }],
    row: { instanceId: 'box-1' },
    token: 'tok', peerId: 'box-1', boxUuid: '', instanceId: 'box-1',
  };
  const { handle, emit, workerSkip, lanPass } = selfTargetClient(ref, logs, () => target);

  emit({ type: 'need_target' });
  assert.equal(ref.posted.length, 1, 'every need_target is answered');
  assert.deepEqual(ref.posted[0].verdict, { run: false, reason: 'self_target' },
    'the row is this box ⇒ the round is refused, in the same shape no_lan_path uses');

  // The worker reports the refused round as a skip (the verdict rode with the target): the ring names
  // self_target and never counts it as a failure.
  workerSkip('self_target', 1);
  workerSkip('self_target', 2);
  assert.deepEqual(handle.lastOutcomes().map((entry) => entry.outcome), ['skipped', 'skipped']);
  assert.equal(handle.lastOutcomes()[0].reason, 'self_target', 'the ring names the self-target reason');
  assert.equal(handle.lastOutcomes()[0].errorCode, '', 'nothing was dialled, so there is no transport code');
  assert.equal(handle.lastOutcomes()[0].pagesSent, 0, 'not one page left the box');
  assert.equal(logs.filter((line) => line === '[box-replica] pass skipped reason=self_target coordinator=coord-1').length, 1,
    'ONE entry line per episode, not one per round');
  assert.equal(logs.filter((line) => line === '[box-replica] self target cleared').length, 0, 'no exit line while it is still a self target');

  // The target is re-pointed at the real coordinator: the first real pass closes the episode once.
  lanPass(3);
  assert.equal(logs.filter((line) => line === '[box-replica] self target cleared').length, 1, 'the exit line names the cleared state');
  assert.ok(logs.some((line) => /core\.db: applied pages=2 bytes=20/.test(line)), 'the normal pass line runs again');
  assert.equal(logs.filter((line) => /pass skipped reason=self_target/.test(line)).length, 1, 'still exactly one entry line');
  handle.stop();
});

test('a target whose every candidate is this box’s own relay origin is refused, and our origin is dropped from the target the worker gets', () => {
  const ref = {};
  const logs = [];
  // Shape A: the coordinator's row, but every candidate it offers is really one of this box's own
  // origins — nothing is left to dial that is not this box. (It is the BOOT target, so the client
  // spawns its worker for it — the shape the guard must refuse from the very first round.)
  let current = {
    url: OWN_RELAY,
    candidates: [{ kind: 'lan', url: OWN_RELAY }, { kind: 'loopback', url: `${OWN_RELAY}/` }],
    row: { instanceId: 'coord-1' },
    token: 'tok', peerId: 'box-1', boxUuid: '', instanceId: 'box-1',
  };
  const { handle, emit } = selfTargetClient(ref, logs, () => current);
  emit({ type: 'need_target' });
  assert.deepEqual(ref.posted[0].verdict, { run: false, reason: 'self_target' },
    'every candidate is ours ⇒ refused, even though none of them is the row we were given');

  // Shape B: a mixed list is NOT a self target — but the candidate that is one of our own origins is
  // dropped before the worker ever sees it.
  current = {
    url: OWN_RELAY,
    candidates: [{ kind: 'lan', url: OWN_RELAY }, { kind: 'lan', url: 'https://192.0.2.10:3556' }],
    row: { instanceId: 'coord-1' },
    token: 'tok', peerId: 'box-1', boxUuid: '', instanceId: 'box-1',
  };
  emit({ type: 'need_target' });
  assert.deepEqual(ref.posted[1].verdict, { run: true, reason: 'ok' }, 'a mixed list still has a real path to the coordinator');
  assert.deepEqual(ref.posted[1].target.candidates, [{ kind: 'lan', url: 'https://192.0.2.10:3556' }],
    'our own origin is not handed to the worker at all');
  assert.equal(ref.posted[1].target.url, OWN_RELAY, 'the pinned target key set is unchanged (url keeps its slot)');
  assert.deepEqual(Object.keys(ref.posted[1].target).sort(),
    ['boxUuid', 'candidates', 'instanceId', 'peerId', 'row', 'token', 'url'],
    'no key was added to the structured-cloneable target');

  // Shape C: our own origin alongside a RELAY leg is not a "self target" verdict (the relay leg is not
  // ours), but the self origin is still stripped, so what the worker is handed is relay-only — which the
  // LAN-only transport refuses with zero dials (tests/box-replica-transport.test.js). Zero bytes leave
  // the box either way; the reason vocabulary simply names the stronger fact (`self_target`) when the
  // whole list is ours.
  current = {
    url: OWN_RELAY,
    candidates: [{ kind: 'lan', url: OWN_RELAY }, { kind: 'relay', url: 'https://relay.example.test' }],
    row: { instanceId: 'coord-1' },
    token: 'tok', peerId: 'box-1', boxUuid: '', instanceId: 'box-1',
  };
  emit({ type: 'need_target' });
  assert.deepEqual(ref.posted[2].verdict, { run: true, reason: 'ok' }, 'the relay leg is not ours, so the list is not all-ours');
  assert.deepEqual(ref.posted[2].target.candidates, [{ kind: 'relay', url: 'https://relay.example.test' }],
    'our own origin is gone; only the relay leg the transport refuses without dialling survives');

  // Shape C: an unknown identity (a throwing reader) never refuses a pass by itself — the guard is a
  // positive comparison, never a fail-closed one.
  const { startBoxReplica } = require('../lib/box-replica-client');
  const otherRef = {};
  const otherLogs = [];
  const other = startBoxReplica({
    dataDir: '/tmp/data',
    dbs: ['core.db'],
    gate: () => ({ run: true, reason: 'ok', coordinatorId: 'coord-1' }),
    passGate: () => ({ run: true, reason: 'ok' }),
    getTarget: () => ({ url: 'https://192.0.2.10:3556', candidates: [{ kind: 'lan', url: 'https://192.0.2.10:3556' }], row: { instanceId: 'coord-1' }, token: 'tok', peerId: 'box-1' }),
    selfId: () => { throw new Error('no identity in this harness'); },
    selfOrigins: () => { throw new Error('no origins in this harness'); },
    WorkerClass: spyWorkerFactory(otherRef),
    log: (line) => otherLogs.push(line),
  });
  for (const fn of otherRef.handlers.message || []) fn({ type: 'need_target' });
  assert.deepEqual(otherRef.posted[0].verdict, { run: true, reason: 'ok' }, 'an unreadable identity never refuses a pass by itself');
  other.stop();
  handle.stop();
});

test('an unreadable target is still answered (a null target, a run verdict) — the worker is never left waiting', () => {
  const { startBoxReplica } = require('../lib/box-replica-client');
  const ref = {};
  const logs = [];
  let broken = false;
  const good = {
    url: 'https://192.0.2.10:3556',
    candidates: [{ kind: 'lan', url: 'https://192.0.2.10:3556' }],
    row: { instanceId: 'coord-1' },
    token: 'tok', peerId: 'box-1', boxUuid: '', instanceId: 'box-1',
  };
  const handle = startBoxReplica({
    dataDir: '/tmp/data',
    dbs: ['core.db'],
    gate: () => ({ run: true, reason: 'ok', coordinatorId: 'coord-1' }),
    passGate: () => ({ run: true, reason: 'ok' }),
    getTarget: () => { if (broken) throw new Error('registry unreadable'); return good; },
    selfId: () => 'box-1',
    selfOrigins: () => [OWN_RELAY],
    WorkerClass: spyWorkerFactory(ref),
    log: (line) => logs.push(line),
  });
  const emit = (message) => { for (const fn of ref.handlers.message || []) fn(message); };

  broken = true;
  emit({ type: 'need_target' });
  assert.equal(ref.posted.length, 1, 'the reply is ALWAYS posted — the worker waits for it');
  assert.equal(ref.posted[0].target, null, 'an unreadable target posts null: the worker keeps dialling the target it has');
  assert.deepEqual(ref.posted[0].verdict, { run: true, reason: 'ok' },
    'the self-target guard is a positive comparison over a null target — it never refuses or throws by itself');
  handle.stop();
});
