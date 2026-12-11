'use strict';

// The primary's
// per-host deadline ledger. Pure/in-memory except for the injectable `readStall`
// hook (default reads <registry>/<hostId>-stall.json via lib/host-registry.js's
// hostStallFilePath).

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { createHostHealthLedger } = require('../lib/host-health-ledger');
const { CRASH_CAP_WINDOW_MS } = require('../lib/host-crash-cap');

describe('host-health-ledger recordMiss/verdict', () => {
  it('two consecutive hard misses produce an unresponsive verdict', () => {
    const ledger = createHostHealthLedger();
    const first = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(first, null);
    assert.strictEqual(ledger.verdict('host-1'), 'ok');
    const second = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(second && second.verdict, 'unresponsive');
    assert.strictEqual(second.misses, 2);
    assert.strictEqual(ledger.verdict('host-1'), 'unresponsive');
  });

  it('a reply between two misses resets the consecutive count', () => {
    const ledger = createHostHealthLedger();
    ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    ledger.recordReply('host-1');
    const result = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(result, null);
    assert.strictEqual(ledger.verdict('host-1'), 'ok');
  });

  it('a soft-kind miss is ignored entirely (no state change)', () => {
    const ledger = createHostHealthLedger();
    const r1 = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'soft', deadlineMs: 60000 });
    const r2 = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'soft', deadlineMs: 60000 });
    assert.strictEqual(r1, null);
    assert.strictEqual(r2, null);
    assert.strictEqual(ledger.verdict('host-1'), 'ok');
  });

  it('a hard miss below the 30s deadline floor is ignored', () => {
    const ledger = createHostHealthLedger();
    const r1 = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 2000 });
    const r2 = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 2000 });
    assert.strictEqual(r1, null);
    assert.strictEqual(r2, null);
    assert.strictEqual(ledger.verdict('host-1'), 'ok');
  });

  it('a stall report >= stallThresholdMs at the moment of a single miss is enough', () => {
    const stall = { op: 'serialize', sessionId8: 'abcd1234', durationMs: 31000 };
    const ledger = createHostHealthLedger({ readStall: () => stall });
    const result = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(result && result.verdict, 'unresponsive');
    assert.strictEqual(result.misses, 1);
    assert.deepStrictEqual(result.stall, stall);
  });

  it('a stall report below stallThresholdMs does NOT shortcut the miss count', () => {
    const stall = { op: 'serialize', sessionId8: 'abcd1234', durationMs: 1000 };
    const ledger = createHostHealthLedger({ readStall: () => stall });
    const result = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(result, null);
    assert.strictEqual(ledger.verdict('host-1'), 'ok');
  });

  it('once a host has a verdict, further misses are idempotent (return null, verdict holds)', () => {
    const ledger = createHostHealthLedger();
    ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(ledger.verdict('host-1'), 'unresponsive');
    const third = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(third, null);
    assert.strictEqual(ledger.verdict('host-1'), 'unresponsive');
  });

  it('markCapped moves the verdict to unresponsive-capped', () => {
    const ledger = createHostHealthLedger();
    ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    ledger.markCapped('host-1');
    assert.strictEqual(ledger.verdict('host-1'), 'unresponsive-capped');
    // idempotent: further misses after capped still return null
    const after = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(after, null);
    assert.strictEqual(ledger.verdict('host-1'), 'unresponsive-capped');
  });

  it('forgetHost resets the host back to ok / fresh miss tracking', () => {
    const ledger = createHostHealthLedger();
    ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(ledger.verdict('host-1'), 'unresponsive');
    ledger.forgetHost('host-1');
    assert.strictEqual(ledger.verdict('host-1'), 'ok');
    const result = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(result, null);
    assert.strictEqual(ledger.verdict('host-1'), 'ok');
  });

  it('honors a custom missThreshold', () => {
    const ledger = createHostHealthLedger({ missThreshold: 3 });
    ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(ledger.verdict('host-1'), 'ok');
    const third = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(third && third.verdict, 'unresponsive');
  });

  it('tracks hosts independently', () => {
    const ledger = createHostHealthLedger();
    ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    ledger.recordMiss('host-2', { sessionId: 'sess-b', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(ledger.verdict('host-1'), 'ok');
    assert.strictEqual(ledger.verdict('host-2'), 'ok');
  });

  // 'unresponsive-capped' used to be permanent (markCapped
  // set it forever, recordMiss short-circuited on any non-'ok' verdict), so every
  // snapshot for every session on that host was answered timedOut for the whole
  // life of the primary. It now carries the crash cap's own window as a TTL.
  it('a capped verdict expires after CRASH_CAP_WINDOW_MS and the host becomes ok again', () => {
    let clock = 1000;
    const ledger = createHostHealthLedger({ now: () => clock });
    ledger.markCapped('host-1');
    assert.strictEqual(ledger.verdict('host-1'), 'unresponsive-capped');
    clock += CRASH_CAP_WINDOW_MS - 1;
    assert.strictEqual(ledger.verdict('host-1'), 'unresponsive-capped', 'still capped inside the window');
    clock += 1;
    assert.strictEqual(ledger.verdict('host-1'), 'ok', 'the cap expires with the crash-cap window');
    // ...and the ledger tracks it from scratch again.
    const first = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(first, null);
    const second = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    assert.strictEqual(second && second.verdict, 'unresponsive', 'an expired cap must not block a fresh verdict');
  });

  it('a reply from a capped host clears the cap immediately', () => {
    let clock = 1000;
    const ledger = createHostHealthLedger({ now: () => clock });
    ledger.markCapped('host-1');
    assert.strictEqual(ledger.verdict('host-1'), 'unresponsive-capped');
    ledger.recordReply('host-1');
    assert.strictEqual(ledger.verdict('host-1'), 'ok', 'a host that answered is not capped any more');
  });

  it('verdict() for an unknown host is "ok"', () => {
    const ledger = createHostHealthLedger();
    assert.strictEqual(ledger.verdict('never-seen'), 'ok');
  });

  it('snapshot() reports per-host miss/verdict state', () => {
    const ledger = createHostHealthLedger();
    ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000 });
    const snap = ledger.snapshot();
    assert.strictEqual(snap.hosts['host-1'].misses, 1);
    assert.strictEqual(snap.hosts['host-1'].verdict, 'ok');
    assert.strictEqual(typeof snap.hosts['host-1'].lastMissAt, 'number');
  });

  // readStallFromDataDir's real-filesystem coverage (mkdtemp fixture) lives in
  // tests-integration/host-health-ledger-stall-read.test.js -- the tier lint
  // classifies a real tmpdir fixture as integration, not unit.
});

// A host can be killed
// after coalesced serialize requests hit their hard deadline, even though its
// sessions relayed PTY output moments before (its libuv threadpool was wedged; PTY
// I/O does not use the threadpool). Liveness is "the host sent any frame"; one
// deadlined request family timing out on a host that is still talking is readiness
// ('degraded'), not liveness.
describe('host-health-ledger: a talking host is degraded, never unresponsive', () => {
  // Two hard misses, each with a frame from the host AFTER that request was
  // issued -> never 'unresponsive'; the degraded signal is reported exactly once.
  it('frames after each issuedAt -> no unresponsive, exactly one degraded, misses stay 0', () => {
    let clock = 1000;
    let frameAt = 0;
    const ledger = createHostHealthLedger({ now: () => clock, lastFrameAt: () => frameAt });

    // Request 1 issued at t=9000; the host relayed a frame at t=10000.
    clock = 10000; frameAt = 10000;
    const first = ledger.recordMiss('pool-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000, issuedAt: 9000 });
    assert.equal(first && first.verdict, 'degraded');
    assert.equal(first.misses, 0, 'a degraded signal must not count toward the miss threshold');
    assert.equal(first.lastFrameAgoMs, 0);
    assert.equal(ledger.verdict('pool-1'), 'ok', 'a talking host is never verdicted unresponsive');

    // Request 2 issued at t=69000; the host is still relaying frames.
    clock = 70000; frameAt = 70000;
    const second = ledger.recordMiss('pool-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000, issuedAt: 69000 });
    assert.equal(second, null, 'the degraded signal is reported once per host until a reply');
    assert.equal(ledger.verdict('pool-1'), 'ok');
    assert.equal(ledger.snapshot().hosts['pool-1'].degraded, true);
  });

  // No frame of any kind since the request was issued -> today's behaviour.
  it('two hard misses with lastFrameAt older than issuedAt -> unresponsive as today', () => {
    let clock = 1000;
    let frameAt = 500; // the host went quiet long before either request was issued
    const ledger = createHostHealthLedger({ now: () => clock, lastFrameAt: () => frameAt });

    clock = 20000;
    const first = ledger.recordMiss('pool-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000, issuedAt: 10000 });
    assert.equal(first, null);
    clock = 30000;
    const second = ledger.recordMiss('pool-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000, issuedAt: 20000 });
    assert.equal(second && second.verdict, 'unresponsive');
    assert.equal(second.misses, 2);
    assert.equal(ledger.verdict('pool-1'), 'unresponsive');
  });

  it('a host that never sent a frame is unresponsive (lastFrameAt 0)', () => {
    let clock = 0;
    const ledger = createHostHealthLedger({ now: () => clock, lastFrameAt: () => 0 });
    clock = 100000;
    ledger.recordMiss('pool-2', { sessionId: 's', kind: 'hard', deadlineMs: 60000, issuedAt: 40000 });
    const second = ledger.recordMiss('pool-2', { sessionId: 's', kind: 'hard', deadlineMs: 60000, issuedAt: 100000 });
    assert.equal(second && second.verdict, 'unresponsive');
  });

  // The stall-file shortcut is unchanged and still wins over frames.
  it('a stall >= stallThresholdMs -> unresponsive even with a fresh frame', () => {
    const stall = { op: 'serialize', sessionId8: 'abcd1234', durationMs: 31000 };
    const ledger = createHostHealthLedger({ readStall: () => stall, lastFrameAt: () => 999999 });
    const result = ledger.recordMiss('host-1', { sessionId: 'sess-a', kind: 'hard', deadlineMs: 60000, issuedAt: 1000 });
    assert.equal(result && result.verdict, 'unresponsive');
    assert.equal(result.misses, 1, 'the stall shortcut keeps its single-miss shape');
    assert.deepEqual(result.stall, stall);
  });

  it('recordReply clears the degraded latch', () => {
    let clock = 5000;
    let frameAt = 5000;
    const ledger = createHostHealthLedger({ now: () => clock, lastFrameAt: () => frameAt });
    const first = ledger.recordMiss('pool-1', { sessionId: 's', kind: 'hard', deadlineMs: 60000, issuedAt: 4000 });
    assert.equal(first && first.verdict, 'degraded');

    ledger.recordReply('pool-1');
    assert.equal(ledger.snapshot().hosts['pool-1'].degraded, false);

    // ...and the next talking miss reports once again.
    clock = 20000; frameAt = 20000;
    const again = ledger.recordMiss('pool-1', { sessionId: 's', kind: 'hard', deadlineMs: 60000, issuedAt: 19000 });
    assert.equal(again && again.verdict, 'degraded');
  });

  it('a missing/non-finite issuedAt keeps today\'s counting path', () => {
    const ledger = createHostHealthLedger({ lastFrameAt: () => Date.now() });
    const first = ledger.recordMiss('pool-3', { sessionId: 's', kind: 'hard', deadlineMs: 60000 });
    assert.equal(first, null, 'without an issuedAt there is nothing to compare the frame against');
    const second = ledger.recordMiss('pool-3', { sessionId: 's', kind: 'hard', deadlineMs: 60000 });
    assert.equal(second && second.verdict, 'unresponsive');
  });

  it('a ledger with no lastFrameAt hook behaves exactly as before', () => {
    const ledger = createHostHealthLedger();
    const first = ledger.recordMiss('pool-4', { sessionId: 's', kind: 'hard', deadlineMs: 60000, issuedAt: 1 });
    assert.equal(first, null);
    const second = ledger.recordMiss('pool-4', { sessionId: 's', kind: 'hard', deadlineMs: 60000, issuedAt: 2 });
    assert.equal(second && second.verdict, 'unresponsive');
    assert.equal(ledger.snapshot().hosts['pool-4'].degraded, false);
  });
});
