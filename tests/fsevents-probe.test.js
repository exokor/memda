'use strict';

// The verdict and the deadline are driven through an injected `fsImpl` and an injected clock, so
// nothing here depends on this host's fseventsd being healthy. One test uses the real fs, against a
// temp dir the test owns, to pin the fixed name set `probe-0..probe-2` from the inside.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  probeFsEvents,
  exitCodeFor,
  PROBE_DIR_DEFAULT,
  ATTEMPTS,
  SETTLE_MS,
  DEADLINE_MS,
  DEGRADED_MISSES,
} = require('../tools/fsevents-probe.js');

// A stand-in for node:fs that records what the probe asked of it. Normally, on each
// writeFileSync of `probe-<i>` it emits a matching event after `delayMs`. Failure modes:
// missAttempts [i] — write happens, nothing is ever delivered (silent loss)
// errorAttempts [i] — the watcher emits `error` instead of a delivery
// preWriteAttempts [i] — a stale event naming `probe-<i>` arrives DURING settle,
// before the write, and nothing arrives after (FSEvents
// replays events predating the watch)
// staleAttempts {i:name} — an event naming `name` (e.g. attempt 0's `probe-0`) arrives
// late, into attempt i's watcher; attempt i's own name never
// arrives
// A delivery scheduled on a closed watcher is a no-op, exactly as a real late delivery must
// not resurrect a settled attempt.
function makeFakeFs({
  delayMs = 5,
  missAttempts = [],
  errorAttempts = [],
  watchThrows = false,
  preWriteAttempts = [],
  staleAttempts = {},
  preWriteDelayMs = 2,
  staleDelayMs = 20,
} = {}) {
  const miss = new Set(missAttempts);
  const errors = new Set(errorAttempts);
  const preWrite = new Set(preWriteAttempts);
  const calls = { mkdirSync: 0, watch: 0, writeFileSync: 0, close: 0, errorHandlers: 0 };
  let current = null;
  const fsImpl = {
    mkdirSync() {
      calls.mkdirSync += 1;
    },
    watch(_dir, _opts, cb) {
      const index = calls.watch;
      calls.watch += 1;
      if (watchThrows) throw new Error('watch exploded');
      current = { closed: false, cb, handlers: [] };
      const state = current;
      if (preWrite.has(index)) {
        setTimeout(() => {
          if (!state.closed) cb('rename', `probe-${index}`);
        }, preWriteDelayMs);
      } else if (typeof staleAttempts[index] === 'string') {
        const staleName = staleAttempts[index];
        setTimeout(() => {
          if (!state.closed) cb('rename', staleName);
        }, staleDelayMs);
      }
      const watcher = {
        on(event, handler) {
          if (event === 'error') {
            calls.errorHandlers += 1;
            current.handlers.push(handler);
          }
          return watcher;
        },
        close() {
          calls.close += 1;
          current.closed = true;
        },
      };
      return watcher;
    },
    writeFileSync(file) {
      const index = calls.writeFileSync;
      calls.writeFileSync += 1;
      const state = current;
      if (!state || miss.has(index) || preWrite.has(index) || typeof staleAttempts[index] === 'string') {
        return;
      }
      const name = path.basename(file);
      if (errors.has(index)) {
        setTimeout(() => {
          if (!state.closed) for (const handler of state.handlers) handler(new Error('watch error'));
        }, delayMs);
        return;
      }
      setTimeout(() => {
        if (!state.closed) state.cb('rename', name);
      }, delayMs);
    },
  };
  return { fsImpl, calls };
}

// Exercise the macOS branch on every host with a deterministic clock. Each one-ms
// tick drains promise continuations so sequential attempts start at their true time.
const clockTests = new WeakSet();
async function runProbe(t, options) {
  if (!clockTests.has(t)) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    clockTests.add(t);
  }
  const result = probeFsEvents({ platform: 'darwin', ...options });
  const budget = (options.attempts || ATTEMPTS)
    * ((options.settleMs ?? SETTLE_MS) + (options.deadlineMs ?? DEADLINE_MS) + 1);
  for (let tick = 0; tick <= budget; tick += 1) {
    t.mock.timers.tick(1);
    await Promise.resolve();
  }
  return result;
}

test('constants match the contract', () => {
  assert.equal(PROBE_DIR_DEFAULT, path.join(os.homedir(), '.cache', 'ctm-memda', 'fsevents-probe'));
  assert.equal(ATTEMPTS, 3);
  assert.equal(SETTLE_MS, 300);
  assert.equal(DEADLINE_MS, 1000);
  assert.equal(DEGRADED_MISSES, 1);
});

test('a delivering watcher yields ok with every deliveredMs under the deadline', async (t) => {
  const { fsImpl, calls } = makeFakeFs({ delayMs: 5 });
  const result = await runProbe(t, { dir: '/fake/probe', fsImpl, settleMs: 10, deadlineMs: 100 });
  assert.equal(result.verdict, 'ok');
  assert.equal(result.attempts.length, 3);
  for (const attempt of result.attempts) {
    assert.equal(typeof attempt.deliveredMs, 'number');
    assert.equal(attempt.deliveredMs, 5); /* fake-clock: injected event delay, not host performance */
  }
  assert.equal(calls.watch, 3);
  assert.equal(calls.writeFileSync, 3);
  assert.equal(calls.close, 3);
});

test('a watcher that never delivers yields degraded', async (t) => {
  const { fsImpl } = makeFakeFs({ delayMs: 5, missAttempts: [0, 1, 2] });
  const result = await runProbe(t, { dir: '/fake/probe', fsImpl, settleMs: 10, deadlineMs: 100 });
  assert.equal(result.verdict, 'degraded');
  assert.deepEqual(result.attempts.map((a) => a.deliveredMs), [null, null, null]);
});

test('one of three missing is degraded (a healthy host never misses)', async (t) => {
  const { fsImpl } = makeFakeFs({ delayMs: 5, missAttempts: [1] });
  const result = await runProbe(t, { dir: '/fake/probe', fsImpl, settleMs: 10, deadlineMs: 100 });
  assert.equal(result.verdict, 'degraded');
  assert.equal(result.attempts[1].deliveredMs, null);
  assert.equal(result.attempts.filter((a) => a.deliveredMs === null).length, 1);
});

test('two of three missing is degraded', async (t) => {
  const { fsImpl } = makeFakeFs({ delayMs: 5, missAttempts: [0, 2] });
  const result = await runProbe(t, { dir: '/fake/probe', fsImpl, settleMs: 10, deadlineMs: 100 });
  assert.equal(result.verdict, 'degraded');
  assert.equal(result.attempts.filter((a) => a.deliveredMs === null).length, 2);
});

test('meta: the deadline decides, not the happy path (150 ms > 100 ms → degraded; 5 ms → ok)', async (t) => {
  const slow = makeFakeFs({ delayMs: 150 });
  const slowResult = await runProbe(t, { dir: '/fake/probe', fsImpl: slow.fsImpl, settleMs: 10, deadlineMs: 100 });
  assert.equal(slowResult.verdict, 'degraded');
  assert.deepEqual(slowResult.attempts.map((a) => a.deliveredMs), [null, null, null]);

  const fast = makeFakeFs({ delayMs: 5 });
  const fastResult = await runProbe(t, { dir: '/fake/probe', fsImpl: fast.fsImpl, settleMs: 10, deadlineMs: 100 });
  assert.equal(fastResult.verdict, 'ok');
});

test('regression: an event arriving during settle (before the write) is not a delivery', async (t) => {
 // FSEvents replays events predating the watch. Two attempts get their own name during
 // settle and nothing after → those are misses → degraded.
  const { fsImpl } = makeFakeFs({ preWriteAttempts: [0, 2] });
  const result = await runProbe(t, { dir: '/fake/probe', fsImpl, settleMs: 10, deadlineMs: 100 });
  assert.equal(result.verdict, 'degraded');
  assert.deepEqual(result.attempts.map((a) => a.deliveredMs), [null, result.attempts[1].deliveredMs, null]);
});

test('regression: attempt 0 late event does not satisfy attempt 1 (names are per-attempt)', async (t) => {
 // The stale `probe-0` lands at 20 ms, i.e. AFTER attempt 1's write at 10 ms, so the
 // startedAt guard cannot help — only per-attempt name matching keeps attempt 1 a miss.
  const { fsImpl } = makeFakeFs({ delayMs: 5, staleAttempts: { 1: 'probe-0' } });
  const result = await runProbe(t, { dir: '/fake/probe', fsImpl, settleMs: 10, deadlineMs: 100 });
  assert.equal(result.attempts[0].deliveredMs !== null, true, 'attempt 0 delivers probe-0');
  assert.equal(result.attempts[1].deliveredMs, null, 'attempt 1 ignores the stale probe-0');
  assert.equal(result.attempts[2].deliveredMs !== null, true, 'attempt 2 delivers probe-2');
  assert.equal(result.verdict, 'degraded', 'the one real miss is a degraded verdict (DEGRADED_MISSES = 1)');
});

test('platform linux is unsupported and touches no filesystem', async () => {
  const { fsImpl, calls } = makeFakeFs();
  const result = await probeFsEvents({ platform: 'linux', fsImpl });
  assert.equal(result.verdict, 'unsupported');
  assert.deepEqual(result.attempts, []);
  assert.equal(result.platform, 'linux');
  assert.equal(result.dir, PROBE_DIR_DEFAULT);
  assert.deepEqual(calls, { mkdirSync: 0, watch: 0, writeFileSync: 0, close: 0, errorHandlers: 0 });
});

test('a watcher "error" event counts as a miss', async (t) => {
  const { fsImpl, calls } = makeFakeFs({ delayMs: 5, errorAttempts: [0, 1] });
  const result = await runProbe(t, { dir: '/fake/probe', fsImpl, settleMs: 10, deadlineMs: 100 });
  assert.equal(result.verdict, 'degraded');
  assert.deepEqual(result.attempts.map((a) => a.deliveredMs), [null, null, result.attempts[2].deliveredMs]);
  assert.equal(calls.errorHandlers, 3);
});

test('a throwing fsImpl never rejects; every attempt is a miss', async (t) => {
  const { fsImpl } = makeFakeFs({ watchThrows: true });
  const result = await runProbe(t, { dir: '/fake/probe', fsImpl, settleMs: 10, deadlineMs: 100 });
  assert.equal(result.verdict, 'degraded');
  assert.deepEqual(result.attempts.map((a) => a.deliveredMs), [null, null, null]);
});

test('exitCodeFor maps ok|unsupported → 0 and degraded → 3', () => {
  assert.equal(exitCodeFor('ok'), 0);
  assert.equal(exitCodeFor('unsupported'), 0);
  assert.equal(exitCodeFor('degraded'), 3);
});

test('the --json object has the expected shape', async (t) => {
  const { fsImpl } = makeFakeFs({ delayMs: 5 });
  const result = await runProbe(t, { dir: '/fake/probe', fsImpl, settleMs: 10, deadlineMs: 100 });
  const round = JSON.parse(JSON.stringify(result));
  assert.deepEqual(Object.keys(round).sort(), ['at', 'attempts', 'dir', 'platform', 'verdict']);
  assert.deepEqual(Object.keys(round.attempts[0]), ['deliveredMs']);
  assert.equal(typeof round.at, 'number');
});

test('ten real calls against a temp dir leave exactly probe-0, probe-1, probe-2', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fsevents-probe-test-'));
 // Only directory/write operations are real: this contract checks fixed filenames,
 // not native watcher delivery (which is unsupported off macOS).
  const fsImpl = { ...fs, watch() { return { on() { return this; }, close() {} }; } };
  try {
    for (let i = 0; i < 10; i += 1) {
      await runProbe(t, { dir, fsImpl, settleMs: 5, deadlineMs: 150 });
    }
    assert.deepEqual(fs.readdirSync(dir).sort(), ['probe-0', 'probe-1', 'probe-2']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
