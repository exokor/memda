'use strict';

// Unit coverage for
// lib/pty-input-writer.js. Every I/O primitive is injected (writeSync/schedule), so this
// exercises FIFO order, partial writes, EAGAIN retry/timeout, poisoned-chunk isolation and
// dispose() semantics without a real PTY fd. See tests-integration/pool-input-ack.test.js
// for the real-process proof against a spawned pool host + real PTY.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createPtyInputWriter } = require('../lib/pty-input-writer');

function eagainError() {
  const err = new Error('EAGAIN: resource temporarily unavailable, write');
  err.code = 'EAGAIN';
  return err;
}

function ebadfError() {
  const err = new Error('EBADF: bad file descriptor, write');
  err.code = 'EBADF';
  return err;
}

// A manual scheduler: `schedule(fn, delayMs)` queues [fn, delayMs] instead of running it,
// and the test drains the queue explicitly -- this makes EAGAIN retry timing deterministic
// and lets tests assert on the delay the writer requested.
function manualScheduler() {
  const pending = [];
  const history = []; // every delayMs ever requested, in order -- never drained
  const schedule = (fn, delayMs) => { pending.push(fn); history.push(delayMs); };
  schedule.flushOne = () => { const fn = pending.shift(); if (fn) fn(); };
  schedule.flushAll = (max = 10000) => {
    let n = 0;
    while (pending.length && n++ < max) { const fn = pending.shift(); fn(); }
  };
  schedule.size = () => pending.length;
  schedule.delays = history;
  return schedule;
}

test('pty-input-writer: writes chunks in FIFO order', () => {
  const written = [];
  const writeSync = (fd, buf, offset, length) => {
    written.push(buf.toString('utf8', offset, offset + length));
    return length;
  };
  const outcomes = [];
  const writer = createPtyInputWriter({ fd: 7, writeSync, onOutcome: (o) => outcomes.push(o) });
  writer.write('a', { inputSeq: 1 });
  writer.write('b', { inputSeq: 2 });
  writer.write('c', { inputSeq: 3 });
  assert.deepEqual(written, ['a', 'b', 'c']);
  assert.deepEqual(outcomes.map((o) => [o.inputSeq, o.outcome]), [[1, 'written'], [2, 'written'], [3, 'written']]);
});

test('pty-input-writer: partial write advances offset and completes on retry', () => {
  let call = 0;
  const written = [];
  const writeSync = (fd, buf, offset, length) => {
    call += 1;
    // First call for this chunk only accepts 1 byte; the rest go through.
    const n = call === 1 ? 1 : length;
    written.push(buf.toString('utf8', offset, offset + n));
    return n;
  };
  const schedule = manualScheduler();
  const outcomes = [];
  const writer = createPtyInputWriter({ fd: 7, writeSync, schedule, onOutcome: (o) => outcomes.push(o) });
  writer.write('hello', { inputSeq: 1 });
  assert.equal(outcomes.length, 0, 'not done after partial write');
  assert.deepEqual(schedule.delays, [0], 'a partial write with progress retries at delay 0, not paced like EAGAIN');
  schedule.flushAll();
  assert.deepEqual(written, ['h', 'ello']);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].outcome, 'written');
});

test('pty-input-writer: EAGAIN is retried via the injected scheduler then written', () => {
  let attempts = 0;
  const writeSync = (fd, buf, offset, length) => {
    attempts += 1;
    if (attempts < 3) throw eagainError();
    return length;
  };
  const schedule = manualScheduler();
  const outcomes = [];
  const writer = createPtyInputWriter({ fd: 7, writeSync, schedule, onOutcome: (o) => outcomes.push(o) });
  writer.write('x', { inputSeq: 42 });
  assert.equal(outcomes.length, 0);
  schedule.flushAll();
  assert.equal(attempts, 3);
  assert.equal(outcomes.length, 1);
  assert.deepEqual([outcomes[0].inputSeq, outcomes[0].outcome], [42, 'written']);
  assert.ok(outcomes[0].retries >= 2);
});

test('pty-input-writer: repeated EAGAIN paces retries with exponential backoff (1,2,4,8,16,32,50,50), never setImmediate', () => {
  let attempts = 0;
  const writeSync = () => {
    attempts += 1;
    throw eagainError(); // never succeeds -- this test only cares about scheduled delays
  };
  const schedule = manualScheduler();
  const writer = createPtyInputWriter({ fd: 7, writeSync, schedule, maxRetryMs: 10_000 });
  writer.write('x', { inputSeq: 1 });
  for (let i = 0; i < 7; i++) schedule.flushOne();
  assert.equal(attempts, 8, 'expected 1 initial attempt + 7 retries');
  assert.deepEqual(schedule.delays, [1, 2, 4, 8, 16, 32, 50, 50],
    `EAGAIN retries must pace with bounded exponential backoff, got ${JSON.stringify(schedule.delays)}`);
});

test('pty-input-writer: EAGAIN past maxRetryMs fails EAGAIN_TIMEOUT and the NEXT chunk still runs', () => {
  const writeSync = (fd, buf, offset, length) => {
    if (buf.toString('utf8').startsWith('stuck')) throw eagainError();
    return length;
  };
  const schedule = manualScheduler();
  let now = 1000;
  const outcomes = [];
  const writer = createPtyInputWriter({
    fd: 7,
    writeSync,
    schedule,
    maxRetryMs: 50,
    onOutcome: (o) => outcomes.push(o),
  });
  // Monkey-patch Date.now via a controllable clock is not part of the API, so
  // advance real time deterministically using the retry-count loop instead:
  // keep flushing until the writer gives up (bounded iterations, no sleep).
  writer.write('stuck', { inputSeq: 1 });
  writer.write('ok', { inputSeq: 2 });
  const deadline = Date.now() + 2000;
  while (outcomes.length < 2 && Date.now() < deadline) {
    schedule.flushOne();
  }
  assert.equal(outcomes.length, 2);
  assert.deepEqual([outcomes[0].inputSeq, outcomes[0].outcome, outcomes[0].code], [1, 'failed', 'EAGAIN_TIMEOUT']);
  assert.deepEqual([outcomes[1].inputSeq, outcomes[1].outcome], [2, 'written']);
});

test('pty-input-writer: a poisoned chunk (EBADF) fails with its code and does not clear the queue', () => {
  const writeSync = (fd, buf) => {
    if (buf.toString('utf8') === 'poison') throw ebadfError();
    return buf.length;
  };
  const outcomes = [];
  const writer = createPtyInputWriter({ fd: 7, writeSync, onOutcome: (o) => outcomes.push(o) });
  writer.write('poison', { inputSeq: 1 });
  writer.write('next', { inputSeq: 2 });
  assert.deepEqual(outcomes.map((o) => [o.inputSeq, o.outcome, o.code]), [
    [1, 'failed', 'EBADF'],
    [2, 'written', undefined],
  ]);
});

test('pty-input-writer: dispose() reports queued chunks as failed DISPOSED', () => {
  const schedule = manualScheduler(); // never flushed -- everything stays queued
  const writeSync = () => { throw eagainError(); };
  const outcomes = [];
  const writer = createPtyInputWriter({ fd: 7, writeSync, schedule, onOutcome: (o) => outcomes.push(o) });
  writer.write('a', { inputSeq: 1 });
  writer.write('b', { inputSeq: 2 });
  writer.dispose();
  assert.deepEqual(outcomes.map((o) => [o.inputSeq, o.outcome, o.code]), [
    [1, 'failed', 'DISPOSED'],
    [2, 'failed', 'DISPOSED'],
  ]);
  // Writes after dispose are inert.
  const result = writer.write('c', { inputSeq: 3 });
  assert.deepEqual(result, { queuedBytes: 0 });
  assert.equal(outcomes.length, 2);
});

test('pty-input-writer: pending() reports chunk/byte/age shape', () => {
  const schedule = manualScheduler();
  const writeSync = () => { throw eagainError(); };
  const writer = createPtyInputWriter({ fd: 7, writeSync, schedule });
  assert.deepEqual(writer.pending(), { chunks: 0, bytes: 0, oldestMs: 0 });
  writer.write('hello', { inputSeq: 1 });
  const pending = writer.pending();
  assert.equal(pending.chunks, 1);
  assert.equal(pending.bytes, 5);
  assert.ok(pending.oldestMs >= 0);
});

test('pty-input-writer: 10,000-chunk burst never touches the libuv threadpool (no FSReqCallback)', () => {
  const writeSync = (fd, buf, offset, length) => length;
  const writer = createPtyInputWriter({ fd: 7, writeSync });
  const before = process._getActiveRequests().length;
  for (let i = 0; i < 10000; i++) writer.write('x', { inputSeq: i });
  const after = process._getActiveRequests().length;
  // writeSync is synchronous and injected here (never touches fs for real), so this is
  // mostly a shape/perf smoke test; the real "no FSReqCallback" proof against a genuine
  // fd is tests-integration/pool-input-ack.test.js's hang-threadpool.js run.
  assert.equal(after, before);
});

// ---------------------------------------------------------------------------------------------
// The input/ack correlation boundary is per ADAPTER INSTANCE,
// not per sessionId. A sessionId is reused by a recreated or adopted incarnation, so a stale
// 'input-ack' written by a destroyed one can arrive while a NEW adapter owns that sessionId --
// the current/live guard in lib/host-input-ack.js alone cannot tell those two apart. The epoch is
// minted by the frame builder (never by the caller, never by an inbound frame), travels with the
// frame, and is echoed back by the child through lib/pty-input-writer.js's per-chunk metadata.

const { createOwnedInputFrame, dispatchOwnedInputAck } = require('../lib/host-input-ack');

function fakeAckManager(entries) {
  const manager = { hosts: new Map(entries), logger: { warn() {} }, seen: [] };
  manager._onInputAck = (sessionId, ack, origin) => manager.seen.push({ sessionId, ack, origin });
  return manager;
}

function writtenAck(extra = {}) {
  return { type: 'input-ack', inputSeq: 1, bytes: 1, outcome: 'written', ...extra };
}

test('host-input-ack: one adapter keeps ONE epoch, a recreated incarnation of the same sessionId gets its own', () => {
  const adapter = { sessionId: 'same-session' };
  const recreated = { sessionId: 'same-session' };
  const first = createOwnedInputFrame(adapter, 'a', 1);
  const second = createOwnedInputFrame(adapter, 'b', 2);
  const other = createOwnedInputFrame(recreated, 'a', 1);
  assert.equal(first.inputEpoch, second.inputEpoch, 'one adapter keeps ONE epoch for its whole lifetime');
  assert.equal(typeof first.inputEpoch, 'string');
  assert.ok(first.inputEpoch.length > 0 && first.inputEpoch.length <= 128, 'the epoch is opaque, non-empty and bounded');
  assert.notEqual(other.inputEpoch, first.inputEpoch, 'a recreated incarnation of the SAME sessionId carries its own epoch');
});

test('host-input-ack: the frame keeps the legacy data/inputSeq normalization and the caller cannot choose the epoch', () => {
  const adapter = { sessionId: 's' };
  const frame = createOwnedInputFrame(adapter, 'hello', 3);
  assert.deepEqual([frame.type, frame.sessionId, frame.data, frame.inputSeq], ['input', 's', 'hello', 3]);
  assert.deepEqual(Object.keys(frame).sort(), ['data', 'inputEpoch', 'inputSeq', 'sessionId', 'type']);
  // Legacy normalization is unchanged: an absent data reads '' and an unparseable inputSeq reads 0.
  const legacy = createOwnedInputFrame(adapter, undefined, 'not-a-number');
  assert.deepEqual([legacy.data, legacy.inputSeq], ['', 0]);
  // A caller-supplied epoch on the payload is ignored -- the binding comes from the adapter.
  const forged = createOwnedInputFrame(adapter, { inputEpoch: 'caller-chosen' }, 1);
  assert.equal(forged.inputEpoch, frame.inputEpoch);
  assert.notEqual(forged.inputEpoch, 'caller-chosen');
});

test('host-input-ack: a bound current adapter attests its own written and failed acks', () => {
  const adapter = { sessionId: 's' };
  const manager = fakeAckManager([['s', adapter]]);
  const epoch = createOwnedInputFrame(adapter, 'x', 4).inputEpoch;

  dispatchOwnedInputAck(manager, 's', { type: 'input-ack', inputSeq: 4, bytes: 1, outcome: 'written', inputEpoch: epoch }, adapter);
  assert.equal(manager.seen.length, 1, 'the frame its owner wrote must attest');
  assert.deepEqual(manager.seen[0].ack, { inputSeq: 4, bytes: 1, outcome: 'written', code: undefined, ms: null });
  assert.equal(manager.seen[0].origin, adapter, 'the third argument stays the actual adapter');

  dispatchOwnedInputAck(manager, 's', { type: 'input-ack', inputSeq: 5, bytes: 2, outcome: 'failed', code: 'EIO', ms: 3, inputEpoch: epoch }, adapter);
  assert.equal(manager.seen.length, 2, "the owner's own failure report still attests");
  assert.deepEqual(manager.seen[1].ack, { inputSeq: 5, bytes: 2, outcome: 'failed', code: 'EIO', ms: 3 });
});

test('host-input-ack: a stale, missing, forged or unbound epoch never attests the current adapter', () => {
  const current = { sessionId: 's' };
  const stale = { sessionId: 's' }; // a destroyed incarnation: same sessionId, other adapter
  const manager = fakeAckManager([['s', current]]);
  const currentEpoch = createOwnedInputFrame(current, 'x', 1).inputEpoch;
  const staleEpoch = createOwnedInputFrame(stale, 'x', 1).inputEpoch;
  assert.notEqual(staleEpoch, currentEpoch);

  dispatchOwnedInputAck(manager, 's', writtenAck({ inputEpoch: staleEpoch }), current);
  dispatchOwnedInputAck(manager, 's', writtenAck(), current);
  dispatchOwnedInputAck(manager, 's', writtenAck({ inputEpoch: '' }), current);
  dispatchOwnedInputAck(manager, 's', writtenAck({ inputEpoch: 'attacker-chosen' }), current);
  dispatchOwnedInputAck(manager, 's', writtenAck({ inputEpoch: 'x'.repeat(129) }), current);
  dispatchOwnedInputAck(manager, 's', writtenAck({ inputEpoch: 42 }), current);
  assert.equal(manager.seen.length, 0, 'only the epoch of the adapter that currently owns the session may attest');

  // The routed adapter check still comes first: the stale adapter's own epoch cannot be used to
  // attest through an adapter that no longer owns the session.
  dispatchOwnedInputAck(manager, 's', writtenAck({ inputEpoch: currentEpoch }), stale);
  assert.equal(manager.seen.length, 0, 'a replaced adapter cannot attest for the session it lost');

  current.closed = true;
  dispatchOwnedInputAck(manager, 's', writtenAck({ inputEpoch: currentEpoch }), current);
  current.closed = false;
  current.ptyClosed = true;
  dispatchOwnedInputAck(manager, 's', writtenAck({ inputEpoch: currentEpoch }), current);
  current.ptyClosed = false;
  assert.equal(manager.seen.length, 0, 'closed origins never report delivery');

  // ... and the same live adapter still attests once it is live again (not a drop-all).
  dispatchOwnedInputAck(manager, 's', writtenAck({ inputEpoch: currentEpoch }), current);
  assert.equal(manager.seen.length, 1);
});

test('host-input-ack: an inbound frame cannot mint a binding for an unbound adapter', () => {
  const unbound = { sessionId: 't' };
  const manager = fakeAckManager([['t', unbound]]);
  dispatchOwnedInputAck(manager, 't', writtenAck({ inputEpoch: 'ingress-minted-epoch' }), unbound);
  assert.equal(manager.seen.length, 0);
  const mintedByOutboundFrame = createOwnedInputFrame(unbound, 'x', 1).inputEpoch;
  assert.notEqual(mintedByOutboundFrame, 'ingress-minted-epoch', 'the epoch comes from the manager-side builder, not the wire');
});

test('pty-input-writer: each chunk keeps its own inputEpoch through written / EAGAIN / failure / dispose', () => {
  const schedule = manualScheduler();
  let flakyAttempts = 0;
  const writeSync = (fd, buf) => {
    const text = buf.toString('utf8');
    if (text === 'boom') { const err = new Error('EIO: i/o error, write'); err.code = 'EIO'; throw err; }
    if (text === 'flaky' && flakyAttempts++ === 0) throw eagainError();
    if (text === 'stuck') throw eagainError();
    return buf.length;
  };
  const outcomes = [];
  const writer = createPtyInputWriter({ fd: 7, writeSync, schedule, onOutcome: (o) => outcomes.push(o) });

  writer.write('ok', { inputSeq: 1, inputEpoch: 'epoch-one' });
  writer.write('boom', { inputSeq: 2, inputEpoch: 'epoch-two' });
  writer.write('legacy', { inputSeq: 3 }); // no epoch: unchanged legacy shape
  writer.write('flaky', { inputSeq: 4, inputEpoch: 'epoch-four' });
  schedule.flushAll();
  assert.deepEqual(outcomes.map((o) => [o.inputSeq, o.outcome, o.code, o.inputEpoch]), [
    [1, 'written', undefined, 'epoch-one'],
    [2, 'failed', 'EIO', 'epoch-two'],
    [3, 'written', undefined, undefined],
    [4, 'written', undefined, 'epoch-four'],
  ], "each chunk reports the epoch it was queued with -- never the writer's current one");

  // Still-queued chunks keep their own epoch when dispose() drops them.
  writer.write('stuck', { inputSeq: 5, inputEpoch: 'epoch-five' });
  writer.write('never', { inputSeq: 6, inputEpoch: 'epoch-six' });
  writer.dispose();
  assert.deepEqual(outcomes.slice(4).map((o) => [o.inputSeq, o.outcome, o.code, o.inputEpoch]), [
    [5, 'failed', 'DISPOSED', 'epoch-five'],
    [6, 'failed', 'DISPOSED', 'epoch-six'],
  ]);
});

test("pty-input-writer: partial writes keep FIFO order and each chunk's own epoch", () => {
  const schedule = manualScheduler();
  const attempts = new Map();
  const writeSync = (fd, buf, offset, length) => {
    const key = buf.toString('utf8');
    const seenAttempts = attempts.get(key) || 0;
    attempts.set(key, seenAttempts + 1);
    return seenAttempts === 0 && length > 1 ? 1 : length; // first attempt is partial
  };
  const outcomes = [];
  const writer = createPtyInputWriter({ fd: 7, writeSync, schedule, onOutcome: (o) => outcomes.push(o) });
  writer.write('ab', { inputSeq: 1, inputEpoch: 'e1' });
  writer.write('cd', { inputSeq: 2, inputEpoch: 'e2' });
  assert.deepEqual(schedule.delays, [0, 0], 'a partial write with progress comes back at delay 0, never paced like EAGAIN');
  assert.equal(outcomes.length, 1, 'only the first chunk completed; the second is still mid-write');
  schedule.flushAll();
  assert.deepEqual(outcomes.map((o) => [o.inputSeq, o.outcome, o.inputEpoch]), [[1, 'written', 'e1'], [2, 'written', 'e2']]);
});

test('pty-input-writer: an out-of-bounds epoch is dropped (legacy shape) rather than forwarded', () => {
  const writeSync = (fd, buf, offset, length) => length;
  const outcomes = [];
  const writer = createPtyInputWriter({ fd: 7, writeSync, onOutcome: (o) => outcomes.push(o) });
  writer.write('a', { inputSeq: 1, inputEpoch: '' });
  writer.write('b', { inputSeq: 2, inputEpoch: 'x'.repeat(129) });
  writer.write('c', { inputSeq: 3, inputEpoch: 42 });
  writer.write('d', { inputSeq: 4, inputEpoch: 'ok' });
  assert.deepEqual(outcomes.map((o) => [o.inputSeq, o.inputEpoch]), [[1, undefined], [2, undefined], [3, undefined], [4, 'ok']]);
});
