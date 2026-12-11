'use strict';
// @test-inputs: ../public/m/reconnect-policy.js

// The phone used to tear its socket down whenever ONE pong came back later than a fixed 2.5 s
// (public/m/app.js WS_FOREGROUND_PONG_TIMEOUT_MS), even though a pong is produced on CTM's main
// thread and can be delayed by main-thread contention. Only 45 s with no inbound frame AT ALL is
// dead. A late pong is slow.
// The deadline itself follows the measured RTT (RFC 6298 RTO = SRTT + max(100 ms, 4·RTTVAR),
// α=1/8, β=1/4), clamped to [2500, 10000].
//
// This is the table test. The estimator is pure — no timers, no DOM — so every row
// below is arithmetic and every expectation is written out longhand rather than recomputed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  createWsLiveness,
  reconnectReconcileMode,
  WS_HEARTBEAT_MS,
  WS_MIN_PONG_DEADLINE_MS,
  WS_MAX_PONG_DEADLINE_MS,
  WS_DEAD_AFTER_MS,
} = require('../public/m/reconnect-policy');

const T0 = 1_700_000_000_000;

test('the constants are the wired ones (25 s tick, 2.5 s floor, 10 s ceiling, 45 s dead)', () => {
  assert.equal(WS_HEARTBEAT_MS, 25_000);
  assert.equal(WS_MIN_PONG_DEADLINE_MS, 2500);
  assert.equal(WS_MAX_PONG_DEADLINE_MS, 10_000);
  assert.equal(WS_DEAD_AFTER_MS, 45_000);
  const liveness = createWsLiveness();
  assert.equal(liveness.heartbeatMs, 25_000);
  assert.equal(liveness.minDeadlineMs, 2500);
  assert.equal(liveness.maxDeadlineMs, 10_000);
  assert.equal(liveness.deadAfterMs, 45_000);
});

test('before any sample the deadline is the 2500 ms floor', () => {
  const liveness = createWsLiveness();
  assert.equal(liveness.pongDeadlineMs(), 2500);
  assert.deepEqual(liveness.snapshot(), { srttMs: 0, rttvarMs: 0, lastInboundAt: 0 });
});

// RFC 6298 sections 2.2/2.3, arithmetic written out: RTO = SRTT + max(100, 4·RTTVAR), clamped.
//
//   R = 100, 1 sample   SRTT 100,  RTTVAR 50      100 + max(100, 200)   = 300   -> 2500 (floor)
//   R = 200, 1 sample   SRTT 200,  RTTVAR 100     200 + max(100, 400)   = 600   -> 2500 (floor)
//   R = 1000, 1 sample  SRTT 1000, RTTVAR 500     1000 + max(100, 2000) = 3000
//   R = 3000, 1 sample  SRTT 3000, RTTVAR 1500    3000 + max(100, 6000) = 9000
//   R = 4000, 1 sample  SRTT 4000, RTTVAR 2000    4000 + max(100, 8000) = 12000 -> 10000 (ceiling)
//   R = 1000 × 10       RTTVAR = 500·0.75^9 = 37.54  1000 + max(100, 150.2) = 1150 -> 2500 (floor)
//   [1000, 500]         RTTVAR 0.75·500 + 0.25·500 = 500, SRTT 0.875·1000 + 0.125·500 = 937.5
//                       937.5 + max(100, 2000) = 2937.5 -> 2938
//   [1000, 500, 500]    RTTVAR 0.75·500 + 0.25·437.5 = 484.375,
//                       SRTT 0.875·937.5 + 0.125·500 = 882.8125
//                       882.8125 + max(100, 1937.5) = 2820.3125 -> 2820
//   [100, 20000]        RTTVAR 0.75·50 + 0.25·19900 = 5012.5,
//                       SRTT 0.875·100 + 0.125·20000 = 2587.5
//                       2587.5 + max(100, 20050) = 22637.5 -> 10000 (ceiling)
test('RFC 6298 seeds SRTT=R, RTTVAR=R/2, then the SRTT/RTTVAR table and its clamp bounds hold', () => {
  const rows = [
    { samples: [100], srttMs: 100, rttvarMs: 50, deadlineMs: 2500 },
    { samples: [200], srttMs: 200, rttvarMs: 100, deadlineMs: 2500 },
    { samples: [1000], srttMs: 1000, rttvarMs: 500, deadlineMs: 3000 },
    { samples: [3000], srttMs: 3000, rttvarMs: 1500, deadlineMs: 9000 },
    { samples: [4000], srttMs: 4000, rttvarMs: 2000, deadlineMs: 10000 },
    { samples: [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000], srttMs: 1000, rttvarMs: 38, deadlineMs: 2500 },
    { samples: [1000, 500], srttMs: 938, rttvarMs: 500, deadlineMs: 2938 },
    { samples: [1000, 500, 500], srttMs: 883, rttvarMs: 484, deadlineMs: 2820 },
    { samples: [100, 20000], srttMs: 2588, rttvarMs: 5013, deadlineMs: 10000 },
  ];
  for (const row of rows) {
    const liveness = createWsLiveness();
    for (const rttMs of row.samples) liveness.observePong(rttMs);
    const label = `RTT samples [${row.samples.join(', ')}]`;
    assert.equal(liveness.pongDeadlineMs(), row.deadlineMs, `${label}: deadline`);
    assert.equal(liveness.snapshot().srttMs, row.srttMs, `${label}: SRTT`);
    assert.equal(liveness.snapshot().rttvarMs, row.rttvarMs, `${label}: RTTVAR`);
  }
});

test('a junk sample counts as a 0 ms RTT and never produces NaN', () => {
  const first = createWsLiveness();
  assert.deepEqual(first.observePong(-5), { srttMs: 0, rttvarMs: 0, lastInboundAt: 0 });
  assert.equal(first.pongDeadlineMs(), 2500, 'a 0 ms sample still floors at 2500');
  assert.deepEqual(first.observePong(undefined), { srttMs: 0, rttvarMs: 0, lastInboundAt: 0 });

  const second = createWsLiveness();
  second.observePong(1000);
  assert.deepEqual(second.snapshot(), { srttMs: 1000, rttvarMs: 500, lastInboundAt: 0 });
  second.observePong('nonsense');
  // RTTVAR 0.75·500 + 0.25·|1000-0| = 625, SRTT 0.875·1000 + 0.125·0 = 875.
  assert.deepEqual(second.snapshot(), { srttMs: 875, rttvarMs: 625, lastInboundAt: 0 });
});

test('the clamp window and the tick/dead options are configurable', () => {
  const liveness = createWsLiveness({ heartbeatMs: 5000, minDeadlineMs: 1000, maxDeadlineMs: 2000, deadAfterMs: 10_000 });
  assert.equal(liveness.heartbeatMs, 5000);
  assert.equal(liveness.deadAfterMs, 10_000);
  assert.equal(liveness.pongDeadlineMs(), 1000, 'no sample -> the configured floor');
  liveness.observePong(9000);
  assert.equal(liveness.pongDeadlineMs(), 2000, '9000 + 18000 clamps to the configured ceiling');
  const inverted = createWsLiveness({ minDeadlineMs: 5000, maxDeadlineMs: 100 });
  assert.equal(inverted.maxDeadlineMs, 5000, 'a ceiling under the floor collapses to the floor');
});

test('verdict(now) — 45 s of silence is dead, an outstanding ping past its deadline is only slow', () => {
  const rows = [
    // no outstanding ping
    { inboundAgoMs: 0, pingAgoMs: 0, expect: 'alive' },
    { inboundAgoMs: 44_999, pingAgoMs: 0, expect: 'alive' },
    { inboundAgoMs: 45_000, pingAgoMs: 0, expect: 'dead' },
    { inboundAgoMs: 60_000, pingAgoMs: 0, expect: 'dead' },
    // a ping sent AFTER the last inbound frame: slow once ITS deadline passed, alive before
    { inboundAgoMs: 2600, pingAgoMs: 2500, expect: 'slow' },
    { inboundAgoMs: 2600, pingAgoMs: 2499, expect: 'alive' },
    // any frame after the ping settles it, however old the ping is
    { inboundAgoMs: 100, pingAgoMs: 9000, expect: 'alive' },
    // Wins over the stale-pong rule: at 45 s of silence the outstanding ping is irrelevant
    { inboundAgoMs: 45_000, pingAgoMs: 100, expect: 'dead' },
  ];
  for (const row of rows) {
    const liveness = createWsLiveness();
    liveness.observeInbound(T0 - row.inboundAgoMs);
    const verdict = liveness.verdict(T0, { pingSentAt: row.pingAgoMs ? T0 - row.pingAgoMs : 0 });
    assert.equal(verdict, row.expect, `inbound ${row.inboundAgoMs} ms ago, ping ${row.pingAgoMs} ms ago`);
  }
});

test('a probe is dead at its own deadline, and alive the moment any frame arrives', () => {
  const rows = [
    { inboundAgoMs: 60_000, pingAgoMs: 2500, expect: 'dead' },
    { inboundAgoMs: 60_000, pingAgoMs: 2499, expect: 'alive' },
    { inboundAgoMs: 10, pingAgoMs: 9000, expect: 'alive' },
    { inboundAgoMs: 60_000, pingAgoMs: 0, expect: 'alive' }, // no outstanding probe
  ];
  for (const row of rows) {
    const liveness = createWsLiveness();
    liveness.observeInbound(T0 - row.inboundAgoMs);
    const verdict = liveness.verdict(T0, { probe: true, pingSentAt: row.pingAgoMs ? T0 - row.pingAgoMs : 0 });
    assert.equal(verdict, row.expect, `probe, inbound ${row.inboundAgoMs} ms ago, ping ${row.pingAgoMs} ms ago`);
  }
});

test('a probe on a socket that never delivered a frame is dead at the deadline (the iOS zombie)', () => {
  const liveness = createWsLiveness();
  assert.equal(liveness.verdict(T0, { probe: true, pingSentAt: T0 - 2499 }), 'alive');
  assert.equal(liveness.verdict(T0, { probe: true, pingSentAt: T0 - 2500 }), 'dead');
  assert.equal(liveness.verdict(T0, {}), 'alive', 'with nothing outstanding a silent socket is not yet dead');
});

test('observeInbound keeps the last real frame time (junk and 0 never rewind it)', () => {
  const liveness = createWsLiveness();
  assert.equal(liveness.observeInbound(T0), T0);
  for (const junk of [NaN, undefined, null, 'x', 0, -1, Infinity]) liveness.observeInbound(junk);
  assert.equal(liveness.snapshot().lastInboundAt, T0);
  assert.equal(liveness.observeInbound(T0 + 1000), T0 + 1000);
});

// ---------------------------------------------------------------------------------------------
//
// The phone used to force a FULL session list on EVERY socket open (the app.js `hello` handler ran
// `refresh({ forceFull: true })`). A foreground `hello` still reconciles the list, but with a
// delta (`since=`), and forces full ONLY after a measured disconnection of at least
// MOBILE_SESSION_CACHE_FRESH_AGE_MS (12 h — app.js:345, the same boundary the cold-boot cache uses).
// The rule below is pure; the source guard proves app.js actually calls it on the hello
// path and never forces true there again. The server stays the authority for a stale `since`
// (lib/standup-incremental.js answers an unknown revision with a full snapshot), so the client never
// has to guess.
// ---------------------------------------------------------------------------------------------
const MOBILE_SESSION_CACHE_FRESH_AGE_MS = 12 * 60 * 60 * 1000;

test('reconnectReconcileMode is full only at/after longGapMs; every unknown or short gap is a delta', () => {
  const rows = [
    // The unknown-gap cases: a page with no earlier socket in this page life is a cold boot, which
    // the 12 h cold-boot cache rule already owns — never a measured gap.
    { label: 'downSince undefined', input: { downSince: undefined, now: T0, longGapMs: MOBILE_SESSION_CACHE_FRESH_AGE_MS }, expect: 'delta' },
    { label: 'downSince 0', input: { downSince: 0, now: T0, longGapMs: MOBILE_SESSION_CACHE_FRESH_AGE_MS }, expect: 'delta' },
    { label: 'downSince NaN', input: { downSince: NaN, now: T0, longGapMs: MOBILE_SESSION_CACHE_FRESH_AGE_MS }, expect: 'delta' },
    { label: 'no input at all', input: undefined, expect: 'delta' },
    { label: 'empty input', input: {}, expect: 'delta' },
    // A 2 s blip is a delta.
    { label: 'gap 2000 ms', input: { downSince: T0 - 2000, now: T0, longGapMs: MOBILE_SESSION_CACHE_FRESH_AGE_MS }, expect: 'delta' },
    // The boundary is inclusive: longGapMs - 1 is a delta, exactly longGapMs is full.
    { label: 'gap = longGapMs - 1', input: { downSince: T0 - (MOBILE_SESSION_CACHE_FRESH_AGE_MS - 1), now: T0, longGapMs: MOBILE_SESSION_CACHE_FRESH_AGE_MS }, expect: 'delta' },
    { label: 'gap = longGapMs', input: { downSince: T0 - MOBILE_SESSION_CACHE_FRESH_AGE_MS, now: T0, longGapMs: MOBILE_SESSION_CACHE_FRESH_AGE_MS }, expect: 'full' },
    { label: 'gap > longGapMs', input: { downSince: T0 - (MOBILE_SESSION_CACHE_FRESH_AGE_MS + 60_000), now: T0, longGapMs: MOBILE_SESSION_CACHE_FRESH_AGE_MS }, expect: 'full' },
    // Clock skew: a downSince in the future (negative gap) is never a full list.
    { label: 'negative gap (clock skew)', input: { downSince: T0 + 5000, now: T0, longGapMs: MOBILE_SESSION_CACHE_FRESH_AGE_MS }, expect: 'delta' },
    // A non-positive / junk bound disables the full path entirely.
    { label: 'longGapMs 0', input: { downSince: T0 - MOBILE_SESSION_CACHE_FRESH_AGE_MS, now: T0, longGapMs: 0 }, expect: 'delta' },
    { label: 'longGapMs undefined', input: { downSince: T0 - MOBILE_SESSION_CACHE_FRESH_AGE_MS, now: T0, longGapMs: undefined }, expect: 'delta' },
    { label: 'longGapMs NaN', input: { downSince: T0 - MOBILE_SESSION_CACHE_FRESH_AGE_MS, now: T0, longGapMs: NaN }, expect: 'delta' },
  ];
  for (const row of rows) {
    assert.equal(reconnectReconcileMode(row.input), row.expect, row.label);
  }
});

// The source guard. It fails LOUDLY (not silently) if the hello handler is refactored
// away, because it asserts the presence of the helper call as well as the absence of the forced full.
const APP_PATH = path.join(__dirname, '..', 'public', 'm', 'app.js');
const APP_SOURCE = fs.readFileSync(APP_PATH, 'utf8');

test('the app.js hello handler reconciles through reconnectReconcileMode and never forces a full refresh', () => {
  const helloIndex = APP_SOURCE.indexOf("if (msg.type !== 'hello'");
  assert.ok(helloIndex >= 0, 'public/m/app.js still contains the hello handler');

  // The reconcile line is the statement that asks the pure helper for the mode.
  const reconcileIndex = APP_SOURCE.indexOf('reconnectReconcileMode', helloIndex);
  assert.ok(reconcileIndex > helloIndex, 'the hello handler calls CtmReconnectPolicy.reconnectReconcileMode');
  assert.equal(APP_SOURCE.indexOf('reconnectReconcileMode', reconcileIndex + 1), -1, 'app.js calls reconnectReconcileMode exactly once');

  const lineStart = APP_SOURCE.lastIndexOf('\n', reconcileIndex) + 1;
  const reconcileLine = APP_SOURCE.slice(lineStart, APP_SOURCE.indexOf('\n', reconcileIndex));
  assert.match(reconcileLine, /refresh\(\{ forceFull: mode === 'full' \}\)/, 'the hello refresh is driven by the computed mode');
  assert.match(reconcileLine, /state\.wsDownSince = 0/, 'the gap stamp is cleared once the mode is computed');
  assert.match(reconcileLine, /longGapMs: MOBILE_SESSION_CACHE_FRESH_AGE_MS/, 'the bound is the existing 12 h constant, not a new one');

  // The handler region (up to the next listener registration) must contain no unconditional full.
  const handlerEnd = APP_SOURCE.indexOf('ws.addEventListener', reconcileIndex);
  const handler = APP_SOURCE.slice(helloIndex, handlerEnd > helloIndex ? handlerEnd : helloIndex + 4000);
  assert.ok(!/forceFull:\s*true/.test(handler), 'the hello path never forces a full refresh');

  // And nowhere else in app.js: the mode expression is the only forceFull on a refresh() call site.
  assert.ok(!/forceFull:\s*true/.test(APP_SOURCE), 'app.js has no unconditional forceFull:true refresh');
  assert.ok(!APP_SOURCE.includes('refresh({ forceFull: true })'), 'app.js has no refresh({ forceFull: true })');
});
