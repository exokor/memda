'use strict';

// Unit coverage for lib/headless-inflight-ops.js -- the per-session op table that
// replaces the ONE shared op-stamp slot pair as the thing that names a wedged
// op, plus the frame-side sanitizer and the report-only overdue edge trigger.
//
// Every duration here is driven by an injected `now`, never a wall clock.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createInFlightOps,
  createOverdueEdgeTrigger,
  sanitizeSessionOps,
  HEADLESS_OP_OVERDUE_MS,
  HEADLESS_OP_FRAME_MAX,
} = require('../lib/headless-inflight-ops');

test('two interleaved sessions both stay listed, each with its own opType', () => {
  const ops = createInFlightOps({ now: () => 1000 });
  const seqA = ops.begin('aaaaaaaa-1111', 'serialize');
  const seqB = ops.begin('bbbbbbbb-2222', 'flush-archive');

  const listed = ops.list().sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  assert.deepEqual(listed.map((e) => [e.sessionId, e.opType, e.seq]), [
    ['aaaaaaaa-1111', 'serialize', seqA],
    ['bbbbbbbb-2222', 'flush-archive', seqB],
  ]);

  // Finishing A leaves B's entry alone...
  assert.equal(ops.end('aaaaaaaa-1111', seqA), true);
  assert.deepEqual(ops.list().map((e) => e.sessionId), ['bbbbbbbb-2222']);
  // ...and a second (stale) end for A is a no-op, not a delete of B's entry.
  assert.equal(ops.end('aaaaaaaa-1111', seqA), false);
  assert.equal(ops.list().length, 1);
});

test('a stale finisher cannot delete a newer op for the same session (compare-and-clear by seq)', () => {
  const ops = createInFlightOps();
  const first = ops.begin('s1', 'feed');
  ops.end('s1', first);
  const second = ops.begin('s1', 'serialize');
  // The first op's finisher runs late, after the second op already started.
  assert.equal(ops.end('s1', first), false, 'seq mismatch must not delete the newer entry');
  assert.equal(ops.list()[0].seq, second);
  assert.equal(ops.list()[0].opType, 'serialize');
});

test('an op that never settles grows ageMs on an injected clock', () => {
  let clock = 5_000;
  const ops = createInFlightOps({ now: () => clock });
  ops.begin('hung-session', 'painted-read');

  assert.equal(ops.oldest(5)[0].ageMs, 0);
  clock = 5_000 + HEADLESS_OP_OVERDUE_MS;
  const [row] = ops.oldest(5);
  assert.equal(row.sid8, 'hung-ses'); // sid8 is the first 8 chars, as framed
  assert.equal(row.op, 'painted-read');
  assert.equal(row.ageMs, HEADLESS_OP_OVERDUE_MS);
  assert.ok(row.seq > 0);
});

test('queued counts the ops behind the running one, including two enqueued before the first starts', () => {
  const ops = createInFlightOps({ now: () => 0 });
  // Two ops enqueued synchronously: neither has started yet when both arrive.
  ops.noteQueued('s1', 1);
  ops.noteQueued('s1', 1);
  ops.begin('s1', 'serialize'); // the first starts: one op still waits behind it
  assert.equal(ops.list()[0].queued, 1);

  ops.noteQueued('s1', 1); // a third op enqueues while the first still runs
  assert.equal(ops.list()[0].queued, 2);
  ops.noteQueued('s1', -1); // ...and is consumed
  assert.equal(ops.list()[0].queued, 1);

  // The runner finishing hands the count to the next op: the second starts with
  // exactly the ops still behind IT.
  const second = ops.begin('s1', 'feed');
  assert.equal(ops.list()[0].queued, 0);
  assert.equal(ops.list()[0].seq, second);
  // No negative depth, ever.
  ops.noteQueued('s1', -5);
  assert.equal(ops.list()[0].queued, 0);
});

test('oldest(n) returns the n oldest first and is a pure read', () => {
  let clock = 0;
  const ops = createInFlightOps({ now: () => clock });
  ops.begin('young', 'feed');
  clock = 100;
  ops.begin('middle', 'serialize');
  clock = 50;
  ops.begin('older', 'painted-seal');

  const rows = ops.oldest(3, 1_000);
  assert.deepEqual(rows.map((r) => [r.op, r.ageMs]), [
    ['feed', 1_000],
    ['painted-seal', 950],
    ['serialize', 900],
  ]);
  assert.equal(ops.oldest(2).length, 2);
  assert.equal(ops.oldest(0).length, 0);
  assert.equal(ops.list().length, 3, 'oldest() must not consume entries');
});

test('sanitizeSessionOps caps at 5, oldest first, strings/numbers only', () => {
  const frame = [
    { sid8: 's1', op: 'feed', ageMs: 10, queued: 2, seq: 1 },
    { sid8: 's2', op: 'serialize', ageMs: 500, queued: 0, seq: 2 },
    { sid8: 's3', op: 'flush-archive', ageMs: 300, queued: 1, seq: 3 },
    { sid8: 's4', op: 'painted-read', ageMs: 5, queued: 0, seq: 4 },
    { sid8: 's5', op: 'drop-painted', ageMs: 90_000, queued: 4, seq: 5 },
    { sid8: 's6', op: 'reset', ageMs: 7, queued: 0, seq: 6 },
    { sid8: 's7', op: 'destroy', ageMs: 9, queued: 0, seq: 7 },
  ];
  const out = sanitizeSessionOps(frame, 5);
  assert.equal(out.length, HEADLESS_OP_FRAME_MAX);
  assert.deepEqual(out.map((e) => e.sid8), ['s5', 's2', 's3', 's1', 's7']);
  for (const entry of out) {
    assert.equal(typeof entry.sid8, 'string');
    assert.equal(typeof entry.op, 'string');
    for (const k of ['ageMs', 'queued', 'seq']) assert.equal(typeof entry[k], 'number', `${k} must be a number`);
  }
  // Garbage is normalised, never thrown; a row with no sid8 is dropped.
  const messy = sanitizeSessionOps([{ sid8: '', op: 1 }, { sid8: 'abc', op: null, ageMs: 'x', queued: 'y', seq: undefined }]);
  assert.deepEqual(messy, [{ sid8: 'abc', op: 'none', ageMs: 0, queued: 0, seq: 0 }]);
  assert.deepEqual(sanitizeSessionOps(null), []);
});

test('exactly one overdue hit per (hostId, sid8, seq) at >= 30000 ms, none below', () => {
  const trigger = createOverdueEdgeTrigger();
  const below = [{ sid8: 'aaaa1111', op: 'feed', ageMs: HEADLESS_OP_OVERDUE_MS - 1, queued: 0, seq: 7 }];
  assert.deepEqual(trigger.next(below, 'pool-1', null), [], '29 999 ms is not overdue');

  const at = [{ sid8: 'aaaa1111', op: 'feed', ageMs: HEADLESS_OP_OVERDUE_MS, queued: 3, seq: 7 }];
  const hits = trigger.next(at, 'pool-1', null);
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0].details, { hostId: 'pool-1', op: 'feed', ageMs: HEADLESS_OP_OVERDUE_MS, queued: 3, seq: 7 });
  assert.equal(hits[0].sessionId, 'aaaa1111', 'no resolver -> the sid8 itself');
  // The same op in the next frame (same seq, still running) must NOT re-report.
  assert.deepEqual(trigger.next([{ ...at[0], ageMs: 45_000 }], 'pool-1', null), []);
  // A different host or a new seq is a new report.
  assert.equal(trigger.next(at, 'pool-2', null).length, 1);
  assert.equal(trigger.next([{ ...at[0], seq: 8 }], 'pool-1', null).length, 1);
});

test('the overdue dedupe set is bounded by the latest frame (keys that leave are pruned)', () => {
  const trigger = createOverdueEdgeTrigger();
  for (let i = 1; i <= 200; i += 1) {
    trigger.next([{ sid8: `sid${i}`, op: 'feed', ageMs: 60_000, queued: 0, seq: i }], 'pool-1', null);
    assert.ok(trigger.size() <= 1, `dedupe set must not grow past the frame, saw ${trigger.size()}`);
  }
  // A frame with no entries prunes everything.
  trigger.next([], 'pool-1', null);
  assert.equal(trigger.size(), 0);
});

test('a frame from ANOTHER host must not prune this host\'s keys (no cross-host re-report)', () => {
  const trigger = createOverdueEdgeTrigger();
  const a = [{ sid8: 'aaaa1111', op: 'painted-read', ageMs: 60_000, queued: 0, seq: 5 }];

  assert.equal(trigger.next(a, 'host-a', null).length, 1, 'host A reports its overdue op once');
  // Host B frames in between, carrying nothing (or something of its own).
  assert.deepEqual(trigger.next([], 'host-b', null), []);
  assert.equal(trigger.next([{ sid8: 'bbbb2222', op: 'feed', ageMs: 31_000, queued: 1, seq: 1 }], 'host-b', null).length, 1);
  // A's same op is still in flight: it must NOT be reported a second time.
  assert.deepEqual(trigger.next([{ ...a[0], ageMs: 75_000 }], 'host-a', null), []);
  assert.deepEqual(trigger.next([{ ...a[0], ageMs: 90_000 }], 'host-a', null), []);
  // B's frame is likewise unaffected by A's later frames.
  assert.deepEqual(trigger.next([{ sid8: 'bbbb2222', op: 'feed', ageMs: 60_000, queued: 0, seq: 1 }], 'host-b', null), []);
  // Two hosts' keys coexist until each host's own frame drops them.
  assert.equal(trigger.size(), 2);
  assert.deepEqual(trigger.next([], 'host-a', null), []);
  assert.equal(trigger.size(), 1, 'only host A\'s keys were pruned');
});

test('a session resolver turns a sid8 into the full sessionId', () => {
  const trigger = createOverdueEdgeTrigger();
  const hits = trigger.next(
    [{ sid8: 'deadbeef', op: 'painted-read', ageMs: 31_000, queued: 0, seq: 1 }],
    'pool-1',
    () => 'deadbeef-cafe-4b1e-9c77-001122334455',
  );
  assert.equal(hits[0].sessionId, 'deadbeef-cafe-4b1e-9c77-001122334455');
});

// An entry's INDEX in the watchdog table IS its opCode, so the six
// names may only ever be APPENDED. 34 = HOST_WATCHDOG_OP_TABLE.length
// as the table stood when this pin was written; the first 34 rows must stay byte-identical.
const LEGACY_OP_TABLE = [
  'none', 'create', 'feed', 'note-input', 'recheck', 'verify-start', 'verify-end',
  'resize', 'set-emit-clamp', 'ack', 'frame-receipt', 'nack', 'client-detached',
  'client-attached', 'keyframe-req', 'frame-undeliverable', 'restore-applied',
  'set-viewing', 'serialize', 'fingerprint', 'getText', 'getTextFull',
  'getViewportText', 'composer-probe', 'getRows', 'reset', 'flush-archive',
  'mirror-status', 'mirrors-report', 'trim-mirrors', 'flush-tail', 'destroy',
  'painted-read', 'drop-painted',
];

test('the six op names are in the table and every legacy index is unchanged', () => {
  const { HOST_WATCHDOG_OP_TABLE } = require('../lib/host-self-truth-watchdog');
  assert.deepEqual(
    HOST_WATCHDOG_OP_TABLE.slice(0, LEGACY_OP_TABLE.length),
    LEGACY_OP_TABLE,
    'appending is the ONLY allowed edit: a reorder or a removal relabels every stamp a live host writes',
  );
  for (const name of ['serialize-bootstrap', 'painted-seal', 'painted-reopen', 'flush-archive', 'painted-read', 'drop-painted']) {
    assert.ok(HOST_WATCHDOG_OP_TABLE.includes(name), `${name} must be in the op table`);
  }
  // Every appended name round-trips through the opCode lookup the stamp uses
  // (index > 0, 0 meaning 'none').
  for (const name of ['serialize-bootstrap', 'painted-seal', 'painted-reopen']) {
    assert.equal(HOST_WATCHDOG_OP_TABLE.indexOf(name), HOST_WATCHDOG_OP_TABLE.lastIndexOf(name));
    assert.ok(HOST_WATCHDOG_OP_TABLE.indexOf(name) > 0);
  }
  // The legacy pin lives in tests/headless-op-stamp.test.js: its EXPECTED_OP_TABLE
  // needs these three names appended.
  assert.equal(HOST_WATCHDOG_OP_TABLE.length, LEGACY_OP_TABLE.length + 3);
});

// ---------------------------------------------------------------------------
// End to end through the real service seam (setOpStampBuffer +
// enqueueSessionOp, the same seam tests/headless-op-stamp.test.js uses): two
// sessions with interleaved async ops are BOTH listed, and the first one to
// finish neither deletes the other's entry nor zeroes the other's shared stamp.
test('finishing A leaves B\'s entry and B\'s shared SAB stamp intact', async () => {
  const svc = require('../lib/headless-term-service');
  const shared = new SharedArrayBuffer(32);
  const buf = new BigInt64Array(shared);
  const opTable = ['none', 'serialize', 'feed'];
  svc.setOpStampBuffer(shared, opTable);
  try {
    let releaseA;
    let clickB;
    const aGate = new Promise((resolve) => { releaseA = resolve; });
    const bGate = new Promise((resolve) => { clickB = resolve; });
    const tick = () => new Promise((resolve) => setImmediate(resolve));

    const a = svc.enqueueSessionOp('aaaaaaaa-1111', () => aGate.then(() => 'a'), 'feed');
    await tick();
    const packedA = Atomics.load(buf, 3);
    assert.notEqual(packedA, 0n, 'A must have stamped slot 3 while it is in flight');

    const b = svc.enqueueSessionOp('bbbbbbbb-2222', () => bGate.then(() => 'b'), 'serialize');
    await tick();
    const packedB = Atomics.load(buf, 3);
    assert.notEqual(packedB, packedA, 'B stamps its own (session, op) over the single shared slot');

    // Both sessions are in flight at the same instant -- the thing one shared
    // slot can never express.
    const bound = svc.bindHeadlessTerminalService({ postMessage: () => {} });
    const listed = bound.getInFlightOps().sort((x, y) => x.sessionId.localeCompare(y.sessionId));
    assert.deepEqual(listed.map((e) => [e.sessionId, e.opType]), [
      ['aaaaaaaa-1111', 'feed'],
      ['bbbbbbbb-2222', 'serialize'],
    ]);

    // A finishes FIRST: its compare-and-clear must not touch B's stamp.
    releaseA();
    assert.equal(await a, 'a');
    assert.equal(Atomics.load(buf, 3), packedB, "A's clear must not erase B's stamp");
    assert.ok(Atomics.load(buf, 2) > 0n, "A's clear must not zero B's started-at");
    assert.deepEqual(bound.getInFlightOps().map((e) => e.sessionId), ['bbbbbbbb-2222']);
    assert.deepEqual(bound.oldestInFlightOps(5).map((e) => [e.sid8, e.op]), [['bbbbbbbb', 'serialize']]);

    // B's own clear still works when it is the current holder.
    clickB();
    assert.equal(await b, 'b');
    assert.equal(Atomics.load(buf, 3), 0n);
    assert.equal(Atomics.load(buf, 2), 0n);
    assert.deepEqual(bound.getInFlightOps(), []);
  } finally {
    svc.setOpStampBuffer(null);
  }
});

test('a direct getViewportText cannot overwrite or delete a wedged chain op for the same session', async () => {
  const svc = require('../lib/headless-term-service');
  const shared = new SharedArrayBuffer(32);
  const buf = new BigInt64Array(shared);
  svc.setOpStampBuffer(shared, ['none', 'serialize', 'feed', 'getViewportText']);
  const SESSION = 'cccccccc-3333';
  try {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tick = () => new Promise((resolve) => setImmediate(resolve));

    // A chain op for this session that never settles: the wedge the fix exists to name.
    const wedged = svc.enqueueSessionOp(SESSION, () => gate, 'serialize');
    await tick();

    const bound = svc.bindHeadlessTerminalService({ postMessage: () => {} });
    const before = bound.getInFlightOps();
    assert.equal(before.length, 1);
    assert.deepEqual([before[0].sessionId, before[0].opType], [SESSION, 'serialize']);
    const seqBefore = before[0].seq;

    // A direct (non-chained) getViewportText for the SAME session, dispatched and
    // completed while the chain op is still wedged. Unknown session -> the handler
    // replies missing:true and resolves, so the op's own finally runs for real.
    const direct = svc.handleMessage({ type: 'getViewportText', sessionId: SESSION, requestId: 'r1' });
    await tick();
    assert.equal(Atomics.load(buf, 3), 0n, 'the direct op still compare-and-clears its own SAB stamp');
    await direct;

    const after = bound.getInFlightOps();
    assert.equal(after.length, 1, 'the wedged chain op must still be listed');
    assert.equal(after[0].seq, seqBefore, 'its seq must be untouched');
    assert.equal(after[0].opType, 'serialize', 'its opType must not be replaced by the direct op');
    assert.equal(bound.oldestInFlightOps(5)[0].op, 'serialize');

    release();
    await wedged;
    assert.deepEqual(bound.getInFlightOps(), []);
  } finally {
    svc.setOpStampBuffer(null);
  }
});
