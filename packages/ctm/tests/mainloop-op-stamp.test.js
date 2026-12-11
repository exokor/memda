'use strict';

// Stall rows name the running op on Linux: before this, a row in
// ~/.memda/logs/ctm-main-stalls.jsonl on Linux carried `op: ""` — the watchdog thread could read
// the op-stamp slots, but nothing on the server ever wrote them. lib/perf-tracker.js's wrap() now
// writes the op's interned code into the watchdog's shared buffer at span entry and restores the
// enclosing span's stamp at exit, and the worker renders the code from the table it grows out of
// `op-name` messages (the server's op names are dynamic strings, so no static table can carry them).
//
// This file pins:
//   * stallInstance() names a dev instance from CTM_INSTANCE_TAG (`dev-<port>`, the mark
//     tools/dev.sh exports), so dev servers stop writing the primary's shared stall log.
//   * The stamp/interning contract — code in slot 3 while the span runs, `postOpName` once
//     per name, correct nesting, and the overflow rule.
//   * End-to-end through the REAL worker: a main thread blocked inside wrap('test:block', …)
//     is rowed with op 'test:block'.
//
// The unit half never spawns anything and resets the module's stamp state in `finally`.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Worker } = require('node:worker_threads');

const perfTracker = require('../lib/perf-tracker');
const { stallInstance, stallLogPath, STALL_LOG_FILE } = require('../lib/mainloop-stall-row');
const { waitFor } = require('../../../tools/wait-for');

// ==========================================================================================
// The dev instance is named from CTM_INSTANCE_TAG
// ==========================================================================================

test('stallInstance reads the dev mark tools/dev.sh exports, and dev still beats the runner', () => {
  // tools/dev.sh:601/:683 export CTM_INSTANCE_TAG="dev-$DEV_CTM_PORT" while keeping DEV_CTM_PORT
  // shell-local, so this is the only dev signal a dev child process carries.
  assert.equal(stallInstance({ CTM_INSTANCE_TAG: 'dev-31000', CTM_PORT: '31000' }), 'dev');
  assert.equal(stallInstance({ CTM_INSTANCE_TAG: 'dev-4456' }), 'dev');
  assert.equal(stallInstance({ DEV_CTM_PORT: '4456' }), 'dev', 'the explicit dev port still wins');
  assert.equal(stallInstance({}), 'primary');
  assert.equal(stallInstance({ CTM_PORT: '31000' }), 'primary', 'a bare port is not a dev mark');

  // The match is anchored and case-sensitive: only the dev.sh shape is a dev instance.
  assert.equal(stallInstance({ CTM_INSTANCE_TAG: 'dev' }), 'primary');
  assert.equal(stallInstance({ CTM_INSTANCE_TAG: 'DEV-31000' }), 'primary');
  assert.equal(stallInstance({ CTM_INSTANCE_TAG: 'xdev-1' }), 'primary');
  assert.equal(stallInstance({ CTM_INSTANCE_TAG: 'primary' }), 'primary');

  // The test runner still wins when there is no dev mark at all...
  assert.equal(stallInstance({ NODE_TEST_CONTEXT: '1' }), 'test');
  assert.equal(stallInstance({ CTM_TEST_HERMETIC: '1' }), 'test');
  assert.equal(stallInstance({ CTM_INSTANCE_TAG: 'dev-31000', NODE_TEST_CONTEXT: '1' }), 'dev', 'dev wins over the runner');

  // ...and the dev answer moves the JSONL out of the shared ~/.memda/logs.
  const dataDir = '/home/someone/.memda/data/ctm-dev';
  const logDir = '/home/someone/.memda/logs';
  assert.equal(
    stallLogPath({ instance: stallInstance({ CTM_INSTANCE_TAG: 'dev-31000' }), dataDir, logDir }),
    path.join(dataDir, 'logs', STALL_LOG_FILE),
  );
});

// ==========================================================================================
// The stamp contract (no worker required)
// ==========================================================================================

function opBuffer() {
  const shared = new SharedArrayBuffer(32);
  return { shared, slots: new BigInt64Array(shared) };
}

test('wrap() stamps the interned code while the span runs, posts the name once, and clears after', () => {
  const { shared, slots } = opBuffer();
  const posted = [];
  perfTracker.setWatchdogOpStamp(shared, (code, name) => posted.push({ code, name }));
  try {
    let inside = null;
    const result = perfTracker.wrap('a:b', () => {
      inside = { startedAtMs: Number(Atomics.load(slots, 2)), code: Number(Atomics.load(slots, 3)) };
      return 'ok';
    })();

    assert.equal(result, 'ok', 'the wrapper returns the function\'s value unchanged');
    assert.equal(posted.length, 1, 'the name is posted exactly once');
    assert.equal(posted[0].name, 'a:b');
    assert.equal(inside.code, posted[0].code, 'slot 3 decodes to the code interned for the name');
    assert.ok(inside.startedAtMs > 0, 'slot 2 carries the span start');
    assert.equal(Atomics.load(slots, 2), 0n, 'the stamp is cleared when the span ends');
    assert.equal(Atomics.load(slots, 3), 0n);

    perfTracker.wrap('a:b', () => {})();
    assert.equal(posted.length, 1, 'a repeated name reuses its code and is not posted again');
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

test('the stamp is held through a throw and cleared on the way out', () => {
  const { shared, slots } = opBuffer();
  perfTracker.setWatchdogOpStamp(shared, () => {});
  try {
    let codeDuringThrow = 0;
    assert.throws(() => perfTracker.wrap('boom:op', () => {
      codeDuringThrow = Number(Atomics.load(slots, 3));
      throw new Error('boom');
    })(), /boom/);
    assert.ok(codeDuringThrow > 0, 'the op was stamped while the throwing span ran');
    assert.equal(Atomics.load(slots, 3), 0n, 'the finally restores the (empty) outer stamp');
    assert.equal(Atomics.load(slots, 2), 0n);
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

test('nested wrap shows the inner name inside and restores the outer name after it returns', () => {
  const { shared, slots } = opBuffer();
  const posted = [];
  perfTracker.setWatchdogOpStamp(shared, (code, name) => posted.push({ code, name }));
  try {
    const readCode = () => Number(Atomics.load(slots, 3));
    let outerInside = 0;
    let innerInside = 0;
    let outerAfterInner = 0;

    perfTracker.wrap('x', () => {
      outerInside = readCode();
      perfTracker.wrap('y', () => { innerInside = readCode(); })();
      outerAfterInner = readCode();
    })();

    const codeOf = (name) => posted.find((p) => p.name === name).code;
    assert.notEqual(codeOf('x'), codeOf('y'), 'the two names intern to different codes');
    assert.equal(outerInside, codeOf('x'), 'the outer span shows x');
    assert.equal(innerInside, codeOf('y'), 'the inner span shows y');
    assert.equal(outerAfterInner, codeOf('x'), 'y restores x when it returns');
    assert.equal(readCode(), 0, 'and x is cleared when the outer span returns');
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

test('an async span holds the stamp only for its synchronous prefix', async () => {
  const { shared, slots } = opBuffer();
  perfTracker.setWatchdogOpStamp(shared, () => {});
  try {
    let codeInPrefix = 0;
    const promise = perfTracker.wrap('async:op', async () => {
      codeInPrefix = Number(Atomics.load(slots, 3));
      await Promise.resolve();
      return 'done';
    })();
    // The awaited continuation is not main-loop blocking, so the stamp is already released.
    assert.equal(Atomics.load(slots, 3), 0n, 'the promise-returning prefix released the stamp');
    assert.equal(await promise, 'done');
    assert.ok(codeInPrefix > 0, 'the synchronous prefix was stamped');
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

test('an inner span that throws restores the outer stamp for the outer to observe', () => {
  const { shared, slots } = opBuffer();
  const posted = [];
  perfTracker.setWatchdogOpStamp(shared, (code, name) => posted.push({ code, name }));
  try {
    const readCode = () => Number(Atomics.load(slots, 3));
    let outerInside = 0;
    let afterCatch = 0;
    perfTracker.wrap('outer:op', () => {
      outerInside = readCode();
      try {
        perfTracker.wrap('inner:op', () => { throw new Error('inner boom'); })();
      } catch {
        /* the outer span handles its own inner failure; the stamp must be back regardless */
      }
      afterCatch = readCode();
    })();

    const codeOf = (name) => posted.find((p) => p.name === name).code;
    assert.equal(outerInside, codeOf('outer:op'), 'the outer span is stamped when it starts');
    assert.equal(afterCatch, codeOf('outer:op'), 'the catching outer span sees its own stamp again');
    assert.equal(readCode(), 0, 'and it is cleared when the outer span returns');
    assert.equal(Atomics.load(slots, 2), 0n);
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

test('a poster that throws is swallowed — a diagnostic poster never breaks the wrapped call', () => {
  const { shared, slots } = opBuffer();
  perfTracker.setWatchdogOpStamp(shared, () => { throw new Error('poster exploded'); });
  try {
    // The first call is the one that interns the name, so it is the one that calls the poster.
    let codeInside = 0;
    assert.doesNotThrow(() => {
      perfTracker.wrap('poster:boom', () => { codeInside = Number(Atomics.load(slots, 3)); })();
    });
    assert.ok(codeInside > 0, 'the span was still stamped');
    assert.equal(perfTracker.wrap('poster:boom', () => 7)(), 7, 'later calls are unaffected');
    assert.equal(Atomics.load(slots, 3), 0n, 'and the stamp is still cleared');
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

test('a buffer too small to hold slots [2]/[3] detaches instead of throwing out of wrap()', () => {
  const { shared, slots } = opBuffer();
  perfTracker.setWatchdogOpStamp(shared, () => {});
  try {
    // 16 bytes was the old size: slot 3 does not exist there, so stamping it would throw RangeError
    // out of every wrapped call. The setter must drop the buffer and leave wrap() untouched.
    perfTracker.setWatchdogOpStamp(new ArrayBuffer(16), () => {});
    assert.equal(perfTracker.wrap('too-small', () => 3)(), 3);
    assert.equal(Atomics.load(slots, 3), 0n, 'the previous buffer was detached, not written');
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

test('re-attaching a different buffer drops the interned codes (a new worker has an empty table)', () => {
  const first = opBuffer();
  const second = opBuffer();
  const firstPosted = [];
  const secondPosted = [];
  try {
    perfTracker.setWatchdogOpStamp(first.shared, (code, name) => firstPosted.push({ code, name }));
    let firstCode = 0;
    perfTracker.wrap('same:name', () => { firstCode = Number(Atomics.load(first.slots, 3)); })();

    perfTracker.setWatchdogOpStamp(second.shared, (code, name) => secondPosted.push({ code, name }));
    let secondCode = 0;
    perfTracker.wrap('same:name', () => { secondCode = Number(Atomics.load(second.slots, 3)); })();

    assert.equal(secondPosted.length, 1, 'the name is re-posted to the new worker');
    assert.equal(secondCode, firstCode, 'and it gets the same code, because the new table starts empty');
    assert.equal(Atomics.load(first.slots, 3), 0n, 'the new buffer is the only one stamped');
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

test('runSyncProbed stamps the same way wrap does', () => {
  const { shared, slots } = opBuffer();
  perfTracker.setWatchdogOpStamp(shared, () => {});
  try {
    let code = 0;
    perfTracker.runSyncProbed('probed:op', () => { code = Number(Atomics.load(slots, 3)); });
    assert.ok(code > 0, 'runSyncProbed routes through wrap() and is stamped too');
    assert.equal(Atomics.load(slots, 3), 0n);
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

test('a full table interns the prefix before the first colon, and 0 when there is no room', () => {
  const { shared, slots } = opBuffer();
  const posted = [];
  perfTracker.setWatchdogOpStamp(shared, (code, name) => posted.push({ code, name }));
  try {
    const run = (name) => perfTracker.wrap(name, () => {})();
    const codeInside = (name) => {
      let code = -1;
      perfTracker.wrap(name, () => { code = Number(Atomics.load(slots, 3)); })();
      return code;
    };

    run('readPool'); // interned first, so its code is the prefix a full table falls back to
    for (let i = 1; i < perfTracker.MAX_OPS; i += 1) run(`op-${i}`);
    assert.equal(posted.length, perfTracker.MAX_OPS, 'the table filled to exactly MAX_OPS');

    assert.equal(
      codeInside('readPool:postMessage:x'),
      posted.find((p) => p.name === 'readPool').code,
      'a new name under a known prefix resolves to the prefix code',
    );
    assert.equal(codeInside('cdn:postMessage:y'), 0, 'a new prefix with no room resolves to 0 (none)');
    assert.equal(codeInside('no-colon-name'), 0, 'a name with no prefix to fall back on resolves to 0');
    assert.equal(codeInside('op-1'), posted.find((p) => p.name === 'op-1').code, 'already-interned names keep their code');
    assert.equal(posted.length, perfTracker.MAX_OPS, 'no extra name was posted');
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

test('no buffer attached leaves the wrapper untouched (the default everywhere else)', () => {
  perfTracker.setWatchdogOpStamp(null); // whatever a previous test left behind
  const { slots } = opBuffer();
  Atomics.store(slots, 3, 7n); // a value that must survive a stamp-less wrap
  try {
    assert.equal(perfTracker.wrap('unwired', () => 5)(), 5);
    assert.equal(Atomics.load(slots, 3), 7n, 'with no buffer attached wrap never touches any buffer');
    assert.equal(Atomics.load(slots, 2), 0n);
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

// ==========================================================================================
// The remaining choke points name the code they run
// ==========================================================================================

// The api-router op-stamp cases live in tests-integration/api-router-parity.test.js — a static
// `require('../lib/api-router')` matches the tier classifier's heavy-module rule (tools/classify-test-tier.js
// HEAVY_REQUIRE_API_RE), which would move this unit file to the integration tier.
const { withHostFrameOp } = require('../lib/perf-tracker-singleton');
const { SessionHostManager } = require('../lib/session-host-manager');
const { createWatchdog } = require('../lib/program/watchdog');
const progEvents = require('../lib/program/events');
const { createFenceAlarmTick } = require('../lib/landing/fence-alarm-tick');

// A minimal tracker double for the tick factories: it records every `namedInterval` name and hands
// back an unref-able handle, so the loop's own semantics (one timer, unref'd, idempotent stop) are
// unchanged while "which op name was this tick registered under" becomes assertable.
function recordingTracker() {
  const names = [];
  return {
    names,
    namedInterval(name) { names.push(name); return { unref() { return this; } }; },
  };
}

// A session-host frame is stamped `host:frame:<type>` on the manager's own dispatch seams.
test('an adopted-host frame dispatch is stamped host:frame:<type>', () => {
  const { shared, slots } = opBuffer();
  const posted = [];
  perfTracker.setWatchdogOpStamp(shared, (code, name) => posted.push({ code, name }));
  try {
    const before = Atomics.load(slots, 3);
    const manager = new SessionHostManager({});
    let during = null;
    manager.hosts.set('sess-1', { _hostId: 'host-1', _handleChildMessage: () => { during = Number(Atomics.load(slots, 3)); } });
    manager._routeAdoptedFrame('host-1', { type: 'data', sessionId: 'sess-1' }, null);
    assert.ok(during > 0, 'the frame dispatch was stamped');
    assert.equal(during, posted.find((p) => p.name === 'host:frame:data').code, 'it decodes to host:frame:data');
    assert.equal(Atomics.load(slots, 3), before, 'and the stamp is restored after the dispatch returned');
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

test('a pool frame routed to its session adapter is stamped too', () => {
  const { shared, slots } = opBuffer();
  const posted = [];
  perfTracker.setWatchdogOpStamp(shared, (code, name) => posted.push({ code, name }));
  try {
    const manager = new SessionHostManager({});
    let during = null;
    manager.hosts.set('sess-2', { _handleChildMessage: () => { during = Number(Atomics.load(slots, 3)); } });
    manager._handlePoolMessage({ type: 'data', sessionId: 'sess-2' });
    assert.ok(during > 0, 'the pool frame dispatch was stamped');
    assert.equal(during, posted.find((p) => p.name === 'host:frame:data').code);
    assert.equal(Atomics.load(slots, 3), 0n, 'restored after return');
  } finally {
    perfTracker.setWatchdogOpStamp(null);
  }
});

// Injected tracker: each raw setInterval tick now registers under its op name when a tracker
// IS injected, and keeps the loop's semantics (one timer, unref'd, idempotent stop).
test('program-watchdog, fence-alarm and program-events-drain ticks run under their op names', () => {
  const watchdogTracker = recordingTracker();
  const watchdog = createWatchdog({
    db: {}, store: () => {}, router: { onWatchdogAlert: () => [] }, perfTracker: watchdogTracker,
  });
  const watchdogLoop = watchdog.startLoop({ intervalMs: 60_000 });
  try {
    assert.deepEqual(watchdogTracker.names, ['timer:program-watchdog']);
  } finally {
    watchdogLoop.stop();
  }

  const fenceTracker = recordingTracker();
  const fence = createFenceAlarmTick({ root: '', workdir: '', target: 'main', tickMs: 60_000, perfTracker: fenceTracker });
  try {
    assert.ok(fence.start(), 'the fence timer is armed');
    assert.deepEqual(fenceTracker.names, ['timer:fence-alarm']);
  } finally {
    fence.stop();
  }

  const eventsTracker = recordingTracker();
  const events = progEvents.createEventRouter({ db: {}, store: () => {}, perfTracker: eventsTracker });
  const eventsLoop = events.startDrainLoop({ intervalMs: 60_000 });
  try {
    assert.deepEqual(eventsTracker.names, ['timer:program-events-drain']);
  } finally {
    eventsLoop.stop();
  }
});

// Singleton default (the PRODUCTION shape): with NO tracker injected, each tick resolves the
// process perf-tracker singleton (`lib/perf-tracker-singleton`) instead of falling back to a bare
// setInterval, so a real stall row names the timer. Proved without scheduling: a `global.setInterval`
// stub captures the callback the singleton's `namedInterval` hands the runtime, and invoking it with a
// fresh op-stamp buffer attached posts the op name the watchdog worker reads.
test('with no tracker injected each tick resolves the singleton and its op name is stamped', () => {
  const realSet = global.setInterval;
  const realClear = global.clearInterval;
  const captured = [];
  global.setInterval = (fn, ms) => { const handle = { fn, ms, unref() { return this; } }; captured.push(handle); return handle; };
  global.clearInterval = () => {};

  const { shared } = opBuffer();
  const posted = [];
  perfTracker.setWatchdogOpStamp(shared, (code, name) => posted.push(name));
  try {
    // watchdog
    let mark = captured.length;
    const watchdog = createWatchdog({ db: {}, store: () => {}, router: { onWatchdogAlert: () => [] } });
    const loop = watchdog.startLoop({ intervalMs: 60_000, onError: () => {} });
    assert.deepEqual(captured.slice(mark).map((h) => h.ms), [60_000], 'the watchdog resolved the singleton and armed one interval');
    loop.stop();

    // fence-alarm
    mark = captured.length;
    const fence = createFenceAlarmTick({ root: '', workdir: '', target: 'main', tickMs: 60_000 });
    assert.ok(fence.start(), 'the fence timer is armed through the singleton');
    assert.deepEqual(captured.slice(mark).map((h) => h.ms), [60_000], 'the fence resolved the singleton too');
    fence.stop();

    // program events drain
    mark = captured.length;
    const events = progEvents.createEventRouter({ db: {}, store: () => {} });
    const eventsLoop = events.startDrainLoop({ intervalMs: 60_000, onError: () => {} });
    assert.deepEqual(captured.slice(mark).map((h) => h.ms), [60_000], 'the drain tick resolved the singleton too');
    eventsLoop.stop();

    // Running each captured callback is what the runtime does on the first tick: the singleton names
    // the op and interns it into the attached buffer, so the poster fires with the timer's op name.
    for (const handle of captured) handle.fn();
    assert.deepEqual(
      posted,
      ['timer:program-watchdog', 'timer:fence-alarm', 'timer:program-events-drain'],
      'each tick stamped its op name without any tracker being injected',
    );
  } finally {
    perfTracker.setWatchdogOpStamp(null);
    global.setInterval = realSet;
    global.clearInterval = realClear;
  }
});

test('a frame with no string type dispatches untouched, never entering the tracker', () => {
  let entered = 0;
  const manager = new SessionHostManager({
    perfTracker: { runSyncProbed: (name, fn) => { entered += 1; return fn(); } },
  });
  const seen = [];
  manager.hosts.set('sess-x', { _hostId: 'host-x', _handleChildMessage: (msg) => seen.push(msg) });
  manager._routeAdoptedFrame('host-x', { sessionId: 'sess-x' }, null); // no `type`
  manager._routeAdoptedFrame('host-x', null, null); // no frame at all
  manager._routeAdoptedFrame('host-x', { type: 7, sessionId: 'sess-x' }, null); // non-string type
  manager._handlePoolMessage({ sessionId: 'sess-x' });
  manager._handlePoolMessage(null);
  assert.equal(entered, 0, 'a frame without a string type is never named');
});

test('a tracker with no namedInterval keeps the plain interval for every tick', () => {
  const realSet = global.setInterval;
  const realClear = global.clearInterval;
  const created = [];
  global.setInterval = (fn, ms) => { const handle = { ms, unref() { return this; } }; created.push(handle); return handle; };
  global.clearInterval = () => {};
  try {
    const degenerate = {}; // injected, but cannot name an interval
    createWatchdog({ db: {}, store: () => {}, router: { onWatchdogAlert: () => [] }, perfTracker: degenerate })
      .startLoop({ intervalMs: 60_000 }).stop();
    createFenceAlarmTick({ root: '', workdir: '', target: 'main', tickMs: 60_000, perfTracker: degenerate })
      .start();
    progEvents.createEventRouter({ db: {}, store: () => {}, perfTracker: degenerate })
      .startDrainLoop({ intervalMs: 60_000 }).stop();
    assert.deepEqual(created.map((h) => h.ms), [60_000, 60_000, 60_000], 'all three kept their periods');
  } finally {
    global.setInterval = realSet;
    global.clearInterval = realClear;
  }
});

// Re-entrancy and degradation: a manager-routed frame funnels through the manager seam AND the
// adapter's `_handleChildMessage`, so the shared helper must hold exactly ONE stamp for the pair; a
// degenerate frame or a tracker that cannot stamp must run the ORIGINAL call untouched.
test('withHostFrameOp holds one stamp across a nested frame and degrades safely', () => {
  const names = [];
  const spy = { runSyncProbed: (name, fn) => { names.push(name); return fn(); } };
  const inner = withHostFrameOp(spy, { type: 'data' }, () => withHostFrameOp(spy, { type: 'data' }, () => 1));
  assert.equal(inner, 1, 'the nested frame returns its own value');
  assert.deepEqual(names, ['host:frame:data'], 'the re-entrancy guard keeps ONE stamp on the hottest path');

  assert.equal(withHostFrameOp(null, { type: 'x' }, () => 'a'), 'a', 'no tracker → plain call');
  assert.equal(withHostFrameOp(spy, null, () => 'b'), 'b', 'no frame → plain call');
  assert.equal(withHostFrameOp(spy, 'frame', () => 'c'), 'c', 'a non-object frame → plain call');
  assert.equal(withHostFrameOp(spy, { type: 7 }, () => 'd'), 'd', 'a non-string type → plain call');
  assert.equal(withHostFrameOp(spy, {}, () => 'e'), 'e', 'a missing type → plain call');
  assert.equal(withHostFrameOp({}, { type: 'x' }, () => 'f'), 'f', 'a tracker with no runSyncProbed → plain call');
  assert.deepEqual(names, ['host:frame:data'], 'no degenerate shape added a stamp');
});

// ==========================================================================================
// End to end through the real watchdog worker
// ==========================================================================================

test('a main thread blocked inside wrap() is rowed with the op name it was running', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-op-stamp-'));
  const logPath = path.join(dir, 'stalls.jsonl');
  const shared = new SharedArrayBuffer(32);
  const heartbeat = new BigInt64Array(shared);
  Atomics.store(heartbeat, 0, BigInt(Date.now()));
  // A large negative cpuMs baseline (as tests-integration/watchdog-worker.test.js uses) keeps the
  // stall from reading as a process suspension for the whole test.
  Atomics.store(heartbeat, 1, BigInt(-1_000_000));

  const worker = new Worker(path.join(__dirname, '..', 'workers', 'watchdog-worker.js'), {
    workerData: {
      shared,
      pid: process.pid,
      intervalMs: 25,
      thresholdMs: 50,
      recordMs: 75,
      logPath,
      // No opTable: the production shape (lib/mainloop-observability.js passes none either), so
      // this also proves the worker grows its table from `op-name` messages alone.
    },
  });
  const rows = [];
  worker.on('message', (msg) => { if (msg && msg.type === 'stall-row') rows.push(msg.row); });

  try {
    perfTracker.setWatchdogOpStamp(shared, (code, name) => worker.postMessage({ type: 'op-name', code, name }));
    // Intern the name BEFORE the block: posting is asynchronous, and a busy loop cannot wait for it.
    perfTracker.wrap('test:block', () => {})();

    Atomics.store(heartbeat, 0, BigInt(Date.now()));
    const startedAt = Date.now();
    perfTracker.wrap('test:block', () => {
      while (Date.now() - startedAt < 600) { /* block the main thread for real */ }
    })();
    // The main thread is alive again: refresh the heartbeat so the worker closes the row window.
    Atomics.store(heartbeat, 0, BigInt(Date.now()));
    Atomics.store(heartbeat, 1, BigInt(-1_000_000));

    const row = await waitFor(
      () => rows.find((r) => r.blockedMs >= 75) || false,
      { label: 'watchdog stall row naming the blocked op' },
    );
    assert.equal(row.op, 'test:block', 'the row names the op the main thread was running');
    assert.ok(row.blockedMs >= 600, `blockedMs is the measured block (got ${row.blockedMs})`);

    // ...and it is on disk, in the JSONL the worker appends.
    const written = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(
      written.some((r) => r.op === 'test:block'),
      'the written row names the op too',
    );
  } finally {
    perfTracker.setWatchdogOpStamp(null);
    await worker.terminate();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
