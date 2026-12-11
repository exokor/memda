'use strict';

// The session-host control-socket dial deadline must not be spent by OUR OWN main-loop stalls.
//
// The dial performs a bounded handshake with the session host. When the server starves its own
// event loop during boot, the 200ms retry timers that would complete the handshake fire late, and
// a plain wall-clock deadline (`Date.now() + timeoutMs`) is spent by that stall: the manager then
// treats a HEALTHY child as dead and SIGTERMs it (lib/session-host-manager.js ~391), killing the
// live session with it. An e2e that depends on the session then fails at whichever assertion runs
// after the kill, so its failure point moves between runs (ping-visible vs claim-visible) even on
// a quiet machine: the stall is the SERVER's own boot work, not other load.
//
// THE INVARIANT: time in which our own event loop was starved is not evidence about the child.
// Credit it back to the deadline -- but bounded, so a permanently stalled server still gives up
// instead of waiting forever (every wait gets a clock WITH a consumer).

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  resolveDialRetryDeadline,
  DIAL_STALL_GRACE_MS,
  DIAL_MAX_STALL_EXTENSION_RATIO,
} = require('../lib/host-dial-stall-clock');
const { extractFunctionSource } = require('./helpers/source-slice');
const {
  createFrameDecoder,
  encodeFrame,
  PROTOCOL_VERSION,
  FLOOR_VERSION,
  CONTROL_CONNECTION_ROLE,
} = require('../lib/host-control-protocol');
const { hostRuntimeCompatibilityDecision } = require('../lib/host-runtime-compatibility');

const dialPath = path.join(__dirname, '..', 'lib', 'host-control-dial.js');
const dialSrc = fs.readFileSync(dialPath, 'utf8');
const DIAL_FIXTURE_CLOSURE_HASH = 'a'.repeat(64);

function createDialHarness(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const dialSource = extractFunctionSource(dialSrc, 'dialControlSocketWithRetry', {
    kind: 'function',
    sourcePath: dialPath,
  }).text;
  const sockets = [];
  class FakeSocket extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
    }

    write() { return true; }
    destroy() { this.destroyed = true; }
  }
  const fakeFs = {
    constants: { F_OK: 0 },
    access(_socketPath, _mode, callback) { callback(null); },
  };
  const fakeNet = {
    createConnection() {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  };
  const dial = vm.runInNewContext(`(${dialSource})`, {
    Date,
    Promise,
    clearTimeout,
    setTimeout,
    fs: fakeFs,
    net: fakeNet,
    createFrameDecoder,
    encodeFrame,
    PROTOCOL_VERSION,
    FLOOR_VERSION,
    CONTROL_CONNECTION_ROLE,
    hostRuntimeCompatibilityDecision,
    hashClosureFiles: () => DIAL_FIXTURE_CLOSURE_HASH,
    resolveDialRetryDeadline,
    DIAL_MAX_STALL_EXTENSION_RATIO,
  });
  return { dial, sockets };
}

function refusalError() {
  const error = new Error('connection refused');
  error.code = 'ECONNREFUSED';
  return error;
}

function compatibleStateFrame() {
  return {
    type: 'state',
    protocolVersion: PROTOCOL_VERSION,
    floorVersion: FLOOR_VERSION,
    closureHash: DIAL_FIXTURE_CLOSURE_HASH,
    closureFiles: [],
    sessions: [],
  };
}

async function settleFakeDial(dialPromise, sockets) {
  if (!dialPromise || !sockets.length) return;
  const active = sockets[sockets.length - 1];
  active.emit('connect');
  active.emit('data', encodeFrame(compatibleStateFrame()));
  await dialPromise;
}

test('a retry timer that fires on schedule credits nothing (steady state is unchanged)', () => {
  const out = resolveDialRetryDeadline({
    deadline: 10_000, scheduledAt: 1_000, firedAt: 1_200, retryDelayMs: 200,
    extendedMs: 0, maxExtensionMs: 10_000,
  });
  assert.equal(out.deadline, 10_000, 'an on-time timer must not move the deadline');
  assert.equal(out.extendedMs, 0);
  assert.equal(out.credited, 0);
});

test('lateness within the grace window is treated as normal jitter, not a stall', () => {
  const out = resolveDialRetryDeadline({
    deadline: 10_000, scheduledAt: 1_000, firedAt: 1_200 + (DIAL_STALL_GRACE_MS - 1), retryDelayMs: 200,
    extendedMs: 0, maxExtensionMs: 10_000,
  });
  assert.equal(out.credited, 0, 'sub-grace lateness is ordinary timer jitter');
  assert.equal(out.deadline, 10_000);
});

test('THE FIX: lateness beyond grace is OUR stall and is credited back to the deadline', () => {
  // A 200ms retry that fires 925ms late: the excess over the scheduled delay is our own stall.
  const out = resolveDialRetryDeadline({
    deadline: 10_000, scheduledAt: 1_000, firedAt: 1_000 + 200 + 925, retryDelayMs: 200,
    extendedMs: 0, maxExtensionMs: 10_000,
  });
  assert.equal(out.credited, 925, 'the excess beyond the scheduled delay is the server-side stall');
  assert.equal(out.deadline, 10_925, 'the child gets that time back');
  assert.equal(out.extendedMs, 925);
});

test('BOUNDED: total credit is capped, so a permanently stalled server still gives up', () => {
  const out = resolveDialRetryDeadline({
    deadline: 10_000, scheduledAt: 1_000, firedAt: 1_000 + 200 + 9_000, retryDelayMs: 200,
    extendedMs: 4_500, maxExtensionMs: 5_000,
  });
  assert.equal(out.credited, 500, 'only the remaining allowance may be credited');
  assert.equal(out.extendedMs, 5_000, 'total extension saturates at the cap');
  assert.equal(out.deadline, 10_500);

  const exhausted = resolveDialRetryDeadline({
    deadline: 10_500, scheduledAt: 2_000, firedAt: 2_000 + 200 + 9_000, retryDelayMs: 200,
    extendedMs: 5_000, maxExtensionMs: 5_000,
  });
  assert.equal(exhausted.credited, 0, 'once the cap is spent, further stalls buy nothing');
  assert.equal(exhausted.deadline, 10_500);
});

test('a clock that jumps backwards never shortens the deadline', () => {
  const out = resolveDialRetryDeadline({
    deadline: 10_000, scheduledAt: 5_000, firedAt: 4_000, retryDelayMs: 200,
    extendedMs: 0, maxExtensionMs: 10_000,
  });
  assert.equal(out.credited, 0);
  assert.equal(out.deadline, 10_000, 'negative lateness must never subtract from the budget');
});

test('malformed input degrades to "no credit", never to a shortened or NaN deadline', () => {
  for (const bad of [undefined, {}, { deadline: 10_000 }, { deadline: NaN, firedAt: 1, scheduledAt: 0 }]) {
    const out = resolveDialRetryDeadline(bad);
    assert.ok(Number.isFinite(out.deadline), `deadline must stay finite for ${JSON.stringify(bad)}`);
    assert.equal(out.credited, 0);
  }
});

test('the cap ratio keeps the worst case bounded relative to the caller timeout', () => {
  assert.ok(DIAL_MAX_STALL_EXTENSION_RATIO >= 1 && DIAL_MAX_STALL_EXTENSION_RATIO <= 4,
    'a sane multiple of the caller timeout, not an open-ended wait');
  assert.ok(DIAL_STALL_GRACE_MS > 0 && DIAL_STALL_GRACE_MS < 1000);
});

test('the dial schedules one retry when a refused socket then closes', async (t) => {
  const { dial, sockets } = createDialHarness(t);
  let dialPromise;
  try {
    dialPromise = dial('/fixture/session-host.sock', { serverBootId: 'retry-close' });
    sockets[0].emit('error', refusalError());
    sockets[0].destroyed = true;
    sockets[0].emit('close');
    t.mock.timers.tick(200);
    assert.equal(sockets.length, 2,
      'one refused connection followed by close should create one successor socket');
  } finally {
    try { await settleFakeDial(dialPromise, sockets); }
    finally { t.mock.timers.reset(); }
  }
});

test('the dial waits for close before retrying after a socket error', async (t) => {
  const { dial, sockets } = createDialHarness(t);
  let dialPromise;
  try {
    dialPromise = dial('/fixture/session-host.sock', { serverBootId: 'retry-error' });
    sockets[0].emit('error', refusalError());
    t.mock.timers.tick(200);
    assert.equal(sockets.length, 1,
      'an error alone must not create a retry while the socket remains open');
    sockets[0].destroyed = true;
    sockets[0].emit('close');
    t.mock.timers.tick(200);
    assert.equal(sockets.length, 2,
      'the close following error should create exactly one successor socket');
  } finally {
    try { await settleFakeDial(dialPromise, sockets); }
    finally { t.mock.timers.reset(); }
  }
});

test('a compatible state resolves the dial and established frames do not retry', async (t) => {
  const { dial, sockets } = createDialHarness(t);
  const states = [];
  const frames = [];
  let dialPromise;
  let dialSettled = false;
  try {
    dialPromise = dial('/fixture/session-host.sock', {
      serverBootId: 'retry-state',
      onState: (state, decision) => states.push({ state, decision }),
      onFrame: (frame) => frames.push(frame),
    });
    dialPromise.then(() => { dialSettled = true; }, () => { dialSettled = true; });
    sockets[0].emit('connect');
    sockets[0].emit('data', encodeFrame(compatibleStateFrame()));
    const conn = await dialPromise;
    assert.strictEqual(conn, sockets[0]);
    assert.equal(states.length, 1);
    assert.equal(states[0].decision.reason, 'compatible');

    const laterFrame = {
      type: 'snapshot', sessionId: 'probe-session', data: 'probe', seq: 1, cols: 80, rows: 24,
    };
    sockets[0].emit('data', encodeFrame(laterFrame));
    assert.deepEqual(frames, [laterFrame]);
    sockets[0].emit('error', refusalError());
    sockets[0].destroyed = true;
    sockets[0].emit('close');
    t.mock.timers.tick(200);
    assert.equal(sockets.length, 1, 'an established hello must not schedule a retry');
  } finally {
    try {
      if (!dialSettled) await settleFakeDial(dialPromise, sockets);
    } finally {
      t.mock.timers.reset();
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Source-contract pin: the dial loop actually consults the stall clock.
// ---------------------------------------------------------------------------------------------

test('source pin: dialControlSocketWithRetry credits stall time instead of using a fixed wall-clock deadline', () => {
  const start = dialSrc.indexOf('function dialControlSocketWithRetry(');
  assert.ok(start >= 0, 'the dial helper must still exist under this name');
  const body = dialSrc.slice(start);
  assert.match(body, /resolveDialRetryDeadline\(/,
    'the retry loop must credit main-loop stall back to the deadline');
  assert.match(body, /let deadline/,
    'the deadline must be reassignable -- a const deadline cannot absorb a stall credit');
  assert.doesNotMatch(body, /const deadline = Date\.now\(\) \+ Math\.max\(0, Number\(timeoutMs\) \|\| 5000\);/,
    'the fixed wall-clock deadline must not come back');
});

test('source pin: the control-socket dial requires the stall clock from its own module', () => {
  assert.match(dialSrc, /require\('\.\/host-dial-stall-clock'\)/);
});
