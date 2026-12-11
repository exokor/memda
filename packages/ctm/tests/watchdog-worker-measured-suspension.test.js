'use strict';

// The stall watchdog runs on a second
// thread, and it is the only in-process observer that is frozen by a process suspension but
// not by a main-thread block. These tests drive `createWatchdogTicker()` — the tick body
// extracted out of workers/watchdog-worker.js — with a fake clock, so "117 s of macOS sleep"
// and "3 s of off-CPU stall" are one assignment each and nothing real is spawned.
//
// What is pinned here:
//   * a stale main heartbeat + an on-time worker => ONE /usr/bin/sample, taken while the
//     stall is still open (the main thread cannot do this at all);
//   * the worker's own lateness measures suspension (selfLateMs), replacing the CPU
//     inference that dropped every off-CPU stall longer than recordMs;
//   * the measured suspension is published to a 3-slot SharedArrayBuffer for the main thread.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { createWatchdogTicker } = require('../workers/watchdog-worker');

const SAMPLE_DIR = path.join(require('node:os').tmpdir(), 'ctm-watchdog-measured-suspension');
const T0 = 1_800_000_000_000; // fixed fake epoch: no wall clock, no flake

function makeTicker(overrides = {}) {
  const state = {
    t: T0,
    wallMs: T0,
    cpuMs: 0,
    messages: [],
    records: [],
    stallFiles: [],
    unlinked: 0,
    warns: [],
    execCalls: [],
  };
  const selfSlots = new BigInt64Array(new SharedArrayBuffer(24));
  const ticker = createWatchdogTicker({
    now: () => state.t,
    readHeartbeat: () => ({ wallMs: state.wallMs, cpuMs: state.cpuMs }),
    readOpStamp: () => ({ op: 'serialize', sessionId8: 'deadbeef', opStartedAtMs: state.wallMs }),
    cpuMs: () => state.cpuMs,
    post: (msg) => state.messages.push(msg),
    // writeRecord now receives the whole stall ROW (it used to receive the gap in ms),
    // and it is called when the stall ENDS rather than when it crosses recordMs.
    writeRecord: (row) => state.records.push(row),
    writeStallFile: (durationMs, cpuFrac, stallStartAt) => state.stallFiles.push({ durationMs, cpuFrac, stallStartAt }),
    unlinkStallFile: () => { state.unlinked += 1; },
    logPath: '/tmp/ctm-watchdog-measured-suspension/stalls.jsonl',
    warn: (line) => state.warns.push(line),
    execFile: (file, args, options, cb) => {
      state.execCalls.push({ file, args, options });
      if (typeof cb === 'function') cb(null, '', '');
    },
    platform: 'darwin',
    pid: 4242,
    intervalMs: 50,
    thresholdMs: 500,
    recordMs: 2000,
    nativeSample: { dir: SAMPLE_DIR },
    selfSlots,
    ...overrides,
  });
  const of = (type) => state.messages.filter((msg) => msg.type === type);
  return { state, ticker, selfSlots, of };
}

test('a stale main heartbeat with the worker on time takes exactly one native sample', () => {
  const h = makeTicker();
  h.state.wallMs = h.state.t - 1200; // main thread stalled >= 1000 ms; the worker is on time

  h.ticker.tick();

  assert.equal(h.state.execCalls.length, 1, 'exactly one sample is issued while the stall is open');
  const call = h.state.execCalls[0];
  assert.equal(call.file, '/usr/bin/sample');
  assert.equal(call.args.length, 5, 'exactly pid, seconds, -mayDie, -file, path');
  assert.deepEqual(call.args.slice(0, 4), ['4242', '2', '-mayDie', '-file']);
  assert.match(call.args[4], new RegExp(`^${SAMPLE_DIR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${path.sep}main-stall-.+\\.txt$`));
  assert.ok(!call.args[4].includes(':'), 'the ISO timestamp in the filename must not contain a colon');
  assert.equal(call.options.timeout, 10000, 'the sample is bounded by a 10 s timeout');

  const sampled = h.of('native-sample');
  assert.equal(sampled.length, 1, 'the worker reports the sample so the main thread can log it');
  assert.equal(sampled[0].gapMs, 1200);
  assert.equal(sampled[0].file, call.args[4], 'the reported file is the file handed to sample');

  h.state.t += 50;
  h.state.wallMs = h.state.t - 5000;
  h.ticker.tick();
  assert.equal(h.state.execCalls.length, 1, 'the latch holds: one native sample per worker');
});

test('a throwing execFile never escapes the tick and is not retried', () => {
  const h = makeTicker({
    execFile: () => { throw new Error('spawn /usr/bin/sample ENOENT'); },
  });
  h.state.wallMs = h.state.t - 1200;
  assert.doesNotThrow(() => h.ticker.tick(), 'the tick must survive a failed spawn');
  assert.equal(h.of('native-sample').length, 0, 'a failed spawn posts nothing');
  const spawnWarns = () => h.state.warns.filter((line) => /native sample could not be spawned/.test(line));
  assert.equal(spawnWarns().length, 1, 'the failure is logged rather than thrown');
  h.state.t += 50;
  h.state.wallMs = h.state.t - 9000;
  assert.doesNotThrow(() => h.ticker.tick());
  assert.equal(spawnWarns().length, 1, 'a failed sample is not retried');
});

test('a 117 s self-gap is a measured suspension — no sample, no stall-start', () => {
  const h = makeTicker();
  h.ticker.tick(); // establishes lastTickAt with a fresh heartbeat
  assert.equal(h.state.messages.length, 0, 'a healthy tick reports nothing');

  const preSleep = h.state.t;
  h.state.t += 117_000; // every thread frozen (macOS sleep): the worker is as late as the heartbeat
  h.state.cpuMs += 79; // post-wake catch-up CPU
  h.ticker.tick();

  assert.equal(h.state.execCalls.length, 0, 'a worker that was frozen too must not sample');
  assert.equal(h.of('stall-start').length, 0, 'resumedAt makes the main gap 0, so no stall starts');
  assert.equal(h.of('stall-record').length, 0);
  const suspended = h.of('suspended');
  assert.equal(suspended.length, 1, 'the suspension is reported once, measured from its own lateness');
  assert.deepEqual(
    { type: suspended[0].type, fromMs: suspended[0].fromMs, toMs: suspended[0].toMs },
    { type: 'suspended', fromMs: preSleep, toMs: preSleep + 117_000 },
  );

  h.state.t += 50; // next on-time tick, heartbeat still pre-sleep
  h.ticker.tick();
  assert.equal(h.state.execCalls.length, 0);
  assert.equal(h.of('stall-start').length, 0, 'the pre-sleep heartbeat is not re-measured as a stall');
});

test('an off-CPU stall (~2% cpu) is recorded, and ends only when the heartbeat resumes', () => {
  const h = makeTicker();
  h.ticker.tick();
  const t0 = h.state.t;

  h.state.t = t0 + 1000;
  h.state.cpuMs = 20; // blocked in a syscall: ~2% CPU, the shape the CPU inference dropped
  h.ticker.tick();
  assert.equal(h.of('stall-start').length, 1, 'the stall is reported while it is still happening');
  assert.equal(h.of('stall-start')[0].gapMs, 1000);
  assert.equal(h.of('stall-start')[0].op, 'serialize', 'the op stamp still names the owning op');
  assert.equal(h.state.records.length, 0, 'nothing is recorded below recordMs');

  h.state.t = t0 + 2000;
  h.state.cpuMs = 40;
  h.ticker.tick();
  // Crossing recordMs opens the row WINDOW and captures its evidence. The row itself is
  // written at stall end, so its blockedMs is the stall and not this tick's gap.
  assert.equal(h.state.records.length, 0, 'the row waits for the stall to end');
  assert.equal(h.of('stall-record').length, 1, 'the threshold crossing is reported (evidence captured)');
  assert.equal(h.of('stall-start').length, 1, 'the stall is not restarted mid-stall');
  assert.ok(h.state.stallFiles.length >= 1, 'the stall file is written while the stall lasts');
  assert.equal(h.of('stall-end').length, 0, 'the stall is not ended while the heartbeat is still stale');

  h.state.t = t0 + 3000; // still stalled, one tick before recovery
  h.state.cpuMs = 60;
  h.ticker.tick();
  assert.equal(h.state.records.length, 0, 'nothing is written while the stall is still open');
  assert.equal(h.of('stall-record').length, 1, 'the window is opened once, however long the stall lasts');
  assert.equal(h.of('stall-end').length, 0);

  h.state.wallMs = t0 + 3000; // main thread came back
  h.state.cpuMs = 60;
  h.state.t = t0 + 3050;
  h.ticker.tick();
  const ends = h.of('stall-end');
  assert.equal(ends.length, 1, 'the stall ends exactly when the heartbeat resumes');
  assert.equal(ends[0].durationMs, 3050);
  assert.equal(h.state.unlinked, 1, 'the stall file is removed on recovery');

  assert.equal(h.state.records.length, 1, 'one row per stall, written when it ends');
  const row = h.state.records[0];
  assert.equal(row.blockedMs, 3000, 'blockedMs is the stall itself: last stamp t0 to resume t0+3000');
  assert.equal(row.startedAt, t0);
  assert.equal(row.endedAt, t0 + 3000);
  assert.equal(row.op, 'serialize', 'the row carries the op this ticker\'s stamp names');
  assert.equal(row.class, 'unknown', 'a darwin ticker carries no linux evidence');
  assert.equal(h.of('stall-row').length, 1, 'and it is handed to the main thread for the diagnostic write');
});

test('no nativeSample, or a non-darwin platform, never spawns', () => {
  const none = makeTicker({ nativeSample: null });
  none.state.wallMs = none.state.t - 5000;
  none.ticker.tick();
  assert.equal(none.state.execCalls.length, 0, 'nativeSample is opt-in (session hosts pass none)');

  const offDarwin = makeTicker({ platform: 'linux' });
  offDarwin.state.wallMs = offDarwin.state.t - 5000;
  offDarwin.ticker.tick();
  assert.equal(offDarwin.state.execCalls.length, 0, '/usr/bin/sample is darwin-only');
});

test('every tick writes the three self slots; a 117 s self-gap writes the suspension', () => {
  const h = makeTicker();
  h.ticker.tick();
  const t0 = h.state.t;
  assert.equal(Atomics.load(h.selfSlots, 0), BigInt(t0), 'slot 0 is this tick time');
  assert.equal(Atomics.load(h.selfSlots, 1), 0n, 'no suspension measured yet');
  assert.equal(Atomics.load(h.selfSlots, 2), 0n);

  h.state.t = t0 + 117_000;
  h.ticker.tick();
  assert.equal(Atomics.load(h.selfSlots, 0), BigInt(t0 + 117_000), 'lastTickAt advances past the freeze');
  assert.equal(Atomics.load(h.selfSlots, 1), BigInt(t0), 'suspendedFrom is the last pre-freeze tick');
  assert.equal(Atomics.load(h.selfSlots, 2), BigInt(t0 + 117_000), 'suspendedTo is the tick that noticed');

  h.state.t = t0 + 117_050;
  h.ticker.tick();
  assert.equal(Atomics.load(h.selfSlots, 0), BigInt(t0 + 117_050), 'lastTickAt advances on every tick');
  assert.equal(Atomics.load(h.selfSlots, 1), BigInt(t0), 'the last measured suspension survives later ticks');
  assert.equal(Atomics.load(h.selfSlots, 2), BigInt(t0 + 117_000));
});
