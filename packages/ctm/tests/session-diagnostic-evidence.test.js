'use strict';

// The wake/freeze EVIDENCE events must not be able to share the base
// writer's fate. This is the ABUSE case, driven through the real batcher with injected timers:
// a degraded writer, an overflowing regular buffer, and a flush that rejects once — none of which
// may cost an evidence row, and none of which may change the regular `pending` path (that path's
// bytes are pinned separately by tests/kernel-diag-log-characterization.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createSessionDiagnosticBatcher } = require('../lib/kernel');
const {
  EVIDENCE_EVENTS, EVIDENCE_CAP, isEvidenceEvent, createEvidenceRing,
  createEvidenceLaneStats, createEvidenceLaneWarner,
} = require('../lib/session-diagnostic-evidence');

// Manually-driven timers, same convention as tests/fixtures/diag-log-scenarios.js: nothing here
// depends on wall-clock timing, so every assertion below is deterministic under load.
function makeTimers() {
  let next = 1;
  const handles = new Map();
  return {
    setTimer(cb) { const h = next++; handles.set(h, cb); return h; },
    clearTimer(h) { handles.delete(h); },
    armedCount() { return handles.size; },
    fireAll() {
      const pending = [...handles.values()];
      handles.clear();
      for (const cb of pending) cb();
    },
  };
}

const flushTick = () => new Promise((resolve) => setImmediate(resolve));

test('isEvidenceEvent accepts exactly the four evidence events (and nothing by prefix)', () => {
  assert.deepEqual([...EVIDENCE_EVENTS].sort(), [
    'client-loaf-burst', 'client-wake-first-tick', 'client-wake-longtasks', 'server-memory',
  ]);
  assert.equal(EVIDENCE_CAP, 64, 'the evidence ring is sized to the urgent lane capacity');
  for (const event of EVIDENCE_EVENTS) assert.equal(isEvidenceEvent(event), true, `${event} is evidence`);
  for (const other of ['client-memory', 'client-loaf-burst-extra', 'client-wake', '', null, undefined]) {
    assert.equal(isEvidenceEvent(other), false, `${String(other)} is not evidence`);
  }
});

test('degraded writer — evidence flushes regardless, the regular buffer re-arms', () => {
  const timers = makeTimers();
  const flushes = [];
  const evidenceFlushes = [];
  const drops = [];
  const b = createSessionDiagnosticBatcher({
    flush: (batch) => flushes.push(batch),
    flushEvidence: (batch) => evidenceFlushes.push(batch),
    isDegraded: () => true,
    isEvidence: isEvidenceEvent,
    onDrop: (n) => drops.push(n),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    flushMs: 1500,
    batchMax: 1000, // > 200 so the enqueue loop itself never triggers a flush
    maxBuffer: 2000,
  });
  for (let i = 0; i < 200; i += 1) b.enqueue('s1', 'frame-apply-slow', { i });
  b.enqueue('s1', 'client-loaf-burst', { maxDurMs: 27871 });
  b.enqueue('s1', 'client-wake-first-tick', { ttpMs: 180 });
  b.enqueue('s1', 'client-wake-longtasks', { count: 3 });
  assert.deepEqual(flushes, [], 'nothing flushed while buffering below batchMax');

  b.flushNow();
  assert.deepEqual(flushes, [], 'a degraded writer still gets NO regular batch');
  assert.equal(evidenceFlushes.length, 1, 'the evidence lane flushed on the same tick');
  assert.deepEqual(
    evidenceFlushes[0].map((row) => row.event),
    ['client-loaf-burst', 'client-wake-first-tick', 'client-wake-longtasks'],
    'exactly the three evidence rows, in enqueue order',
  );
  assert.equal(b.evidencePendingCount(), 0, 'evidence left the ring');
  assert.equal(b.pendingCount(), 200, 'the 200 regular rows are still buffered, untouched');
  assert.equal(timers.armedCount(), 1, 'the regular path re-armed for its next window');
  assert.deepEqual(drops, [], 'no drops anywhere in this scenario');
});

test('a rejected evidence flush is RETAINED and delivered on the next window', async () => {
  const timers = makeTimers();
  const delivered = [];
  const retained = [];
  let attempts = 0;
  const b = createSessionDiagnosticBatcher({
    flush: () => {},
    flushEvidence: (batch) => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error('writer held 27871ms'));
      delivered.push(batch);
      return undefined;
    },
    isDegraded: () => true,
    isEvidence: isEvidenceEvent,
    onEvidenceRetained: (n, error) => retained.push([n, error.message]),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    flushMs: 1500,
    batchMax: 1000,
    maxBuffer: 2000,
  });
  b.enqueue('s1', 'client-loaf-burst', { maxDurMs: 27871 });
  b.enqueue('s1', 'client-wake-first-tick', { ttpMs: 180 });
  b.enqueue('s1', 'client-wake-longtasks', { count: 3 });

  b.flushNow(); // attempt 1 — rejects
  await flushTick();
  assert.equal(attempts, 1);
  assert.deepEqual(retained, [[3, 'writer held 27871ms']], 'onEvidenceRetained(3, err) called once');
  assert.equal(b.evidencePendingCount(), 3, 'the whole batch is back at the front of the ring');
  assert.equal(timers.armedCount(), 1, 'a retry is armed for the next flush window');

  timers.fireAll(); // attempt 2 — succeeds
  await flushTick();
  assert.equal(attempts, 2);
  assert.equal(delivered.length, 1);
  assert.deepEqual(
    delivered[0].map((row) => row.event),
    ['client-loaf-burst', 'client-wake-first-tick', 'client-wake-longtasks'],
    'the retried batch is the SAME 3 rows — nothing was lost to the failure',
  );
  assert.equal(b.evidencePendingCount(), 0);
  assert.equal(retained.length, 1, 'a successful retry does not re-report retention');
});

test('70 evidence rows with evidenceCap 64 keep the newest 64 and drop 6', () => {
  const timers = makeTimers();
  const drops = [];
  const evidenceFlushes = [];
  const b = createSessionDiagnosticBatcher({
    flush: () => {},
    flushEvidence: (batch) => evidenceFlushes.push(batch),
    isEvidence: isEvidenceEvent,
    evidenceCap: 64,
    onDrop: (n) => drops.push(n),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    batchMax: 1000,
    maxBuffer: 2000,
  });
  for (let i = 0; i < 70; i += 1) b.enqueue('s1', 'client-loaf-burst', { i });
  assert.equal(b.evidencePendingCount(), 64);
  // One onDrop call per evicted row — the same convention the regular ring has always used
  // (enqueue pushes a single row, so its overflow is always exactly 1). Six calls, total 6.
  assert.deepEqual(drops, [1, 1, 1, 1, 1, 1], 'the six OLDEST evidence rows were the ones dropped');

  b.flushNow();
  assert.equal(evidenceFlushes.length, 1);
  const kept = evidenceFlushes[0].map((row) => row.details.i);
  assert.equal(kept.length, 64);
  assert.equal(kept[0], 6, 'oldest survivor is row #6');
  assert.equal(kept[63], 69, 'newest row #69 survived');
});

test('regular-buffer overflow past maxBuffer never touches evidence rows', () => {
  const timers = makeTimers();
  const drops = [];
  const flushes = [];
  const evidenceFlushes = [];
  const b = createSessionDiagnosticBatcher({
    flush: (batch) => flushes.push(batch),
    flushEvidence: (batch) => evidenceFlushes.push(batch),
    isDegraded: () => true, // keeps the regular rows buffered so maxBuffer is what trims them
    isEvidence: isEvidenceEvent,
    onDrop: (n) => drops.push(n),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    batchMax: 1000, // flushNow fires here but re-arms (degraded), so maxBuffer is what trims
    maxBuffer: 2000,
  });
  for (let i = 0; i < 2100; i += 1) b.enqueue('s1', 'frame-apply-slow', { i });
  b.enqueue('s1', 'client-loaf-burst', { marker: 'evidence-1' });
  b.enqueue('s1', 'server-memory', { marker: 'evidence-2' });
  b.enqueue('s1', 'client-wake-first-tick', { marker: 'evidence-3' });

  assert.equal(drops.length, 100, 'exactly the 100 oldest REGULAR rows were dropped');
  assert.equal(drops.reduce((total, n) => total + n, 0), 100);
  assert.equal(b.pendingCount(), 2003, 'regular (2000) + evidence (3): the two rings are counted apart');
  assert.equal(b.evidencePendingCount(), 3, 'evidence survived the overflow untouched');

  b.flushNow();
  assert.equal(flushes.length, 0, 'still degraded → no regular batch');
  assert.equal(evidenceFlushes.length, 1);
  assert.deepEqual(
    evidenceFlushes[0].map((row) => row.details.marker),
    ['evidence-1', 'evidence-2', 'evidence-3'],
  );
});

test('flushForExit drains both lanes; sync mode still bypasses the evidence ring', () => {
  const timers = makeTimers();
  const exitFlushes = [];
  const evidenceFlushes = [];
  const writes = [];
  const b = createSessionDiagnosticBatcher({
    flush: () => {},
    flushExit: (batch) => exitFlushes.push(batch),
    flushEvidence: (batch) => evidenceFlushes.push(batch),
    isEvidence: isEvidenceEvent,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    batchMax: 1000,
    maxBuffer: 2000,
  });
  b.enqueue('s1', 'frame-apply-slow', { a: 1 });
  b.enqueue('s1', 'client-loaf-burst', { a: 2 });
  b.flushForExit();
  assert.deepEqual(exitFlushes.map((batch) => batch.map((r) => r.event)), [['frame-apply-slow']]);
  assert.deepEqual(evidenceFlushes.map((batch) => batch.map((r) => r.event)), [['client-loaf-burst']]);
  assert.equal(b.pendingCount(), 0);
  assert.equal(b.evidencePendingCount(), 0, 'an exit flush does not re-arm (last chance, not a retry)');
  assert.equal(timers.armedCount(), 0);

  const sb = createSessionDiagnosticBatcher({
    sync: true,
    writeSync: (...args) => writes.push(args),
    isEvidence: isEvidenceEvent,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  sb.enqueue('s1', 'client-loaf-burst', { a: 3 });
  assert.deepEqual(writes, [['s1', 'client-loaf-burst', { a: 3 }]], 'the kill-switch path writes straight through');
  assert.equal(sb.evidencePendingCount(), 0);
});

// A `client-wake-first-tick` beacon reached ctm.log but NO session_diagnostics row was written and the
// cause was unknowable after the fact. These counters are report-only: they change nothing about what
// is written, retried, dropped, or when — they make the next occurrence NAME its loss point.
function zeroByEvent() {
  const out = {};
  for (const event of EVIDENCE_EVENTS) out[event] = { enqueued: 0, flushedOk: 0 };
  return out;
}

function zeroSnapshot() {
  return {
    enqueued: 0, flushedOk: 0, flushFailed: 0, requeued: 0, droppedOverflow: 0,
    insertedShortfall: 0, lastFailureAt: 0, lastFailure: '', byEvent: zeroByEvent(),
  };
}

test('a rejected evidence flush counts flushFailed + requeued rows, then the retry counts flushedOk', async () => {
  const timers = makeTimers();
  const laneStats = createEvidenceLaneStats();
  let attempts = 0;
  const b = createSessionDiagnosticBatcher({
    flush: () => {},
    flushEvidence: (batch) => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error('writer held 27871ms'));
      return { inserted: batch.length, sessionsSwept: 1 };
    },
    isEvidence: isEvidenceEvent,
    laneStats,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    batchMax: 1000,
    maxBuffer: 2000,
  });
  b.enqueue('s1', 'client-wake-first-tick', { tickMs: 180 });
  b.enqueue('s1', 'client-wake-longtasks', { count: 3 });
  b.enqueue('s1', 'server-memory', { rss: 1 });
  assert.deepEqual(b.stats().byEvent['client-wake-first-tick'], { enqueued: 1, flushedOk: 0 }, 'enqueue is counted when it enters the ring');

  b.flushNow(); // attempt 1 — rejects
  await flushTick();
  const failed = b.stats();
  assert.equal(failed.enqueued, 3, 'all three evidence rows were counted on enqueue');
  assert.equal(failed.flushFailed, 3, 'flushFailed counts ROWS, not batches');
  assert.equal(failed.requeued, 3);
  assert.equal(failed.flushedOk, 0);
  assert.equal(failed.lastFailure, 'writer held 27871ms');
  assert.ok(failed.lastFailureAt > 0, 'the failure is timestamped (epoch ms)');

  timers.fireAll(); // attempt 2 — succeeds
  await flushTick();
  const ok = b.stats();
  assert.equal(ok.flushedOk, 3, 'the retained batch lands as flushedOk rows');
  assert.deepEqual(ok.byEvent['client-wake-first-tick'], { enqueued: 1, flushedOk: 1 });
  assert.deepEqual(ok.byEvent['client-wake-longtasks'], { enqueued: 1, flushedOk: 1 });
  assert.equal(ok.flushFailed, 3, 'counters are monotonic — the failure is still visible after the retry');
});

test('a SYNCHRONOUS throw from flushEvidence is counted the same way', async () => {
  const timers = makeTimers();
  const laneStats = createEvidenceLaneStats();
  const b = createSessionDiagnosticBatcher({
    flush: () => {},
    flushEvidence: () => { throw new Error('sync flush blew up'); },
    isEvidence: isEvidenceEvent,
    laneStats,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    batchMax: 1000,
    maxBuffer: 2000,
  });
  b.enqueue('s1', 'client-loaf-burst', { maxDurMs: 27871 });
  b.enqueue('s1', 'client-loaf-burst', { maxDurMs: 30 });
  b.flushNow();
  await flushTick();
  const snap = b.stats();
  assert.equal(snap.flushFailed, 2);
  assert.equal(snap.requeued, 2);
  assert.equal(snap.lastFailure, 'sync flush blew up');
  assert.equal(b.evidencePendingCount(), 2, 'the synchronous-throw path still requeues (unchanged behaviour)');
});

test('a flush resolving { inserted: 1 } for a 3-row batch reports insertedShortfall === 2', async () => {
  const laneStats = createEvidenceLaneStats();
  const timers = makeTimers();
  const b = createSessionDiagnosticBatcher({
    flush: () => {},
    flushEvidence: () => ({ inserted: 1, sessionsSwept: 0 }),
    isEvidence: isEvidenceEvent,
    laneStats,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    batchMax: 1000,
    maxBuffer: 2000,
  });
  b.enqueue('s1', 'client-loaf-burst', {});
  b.enqueue('s1', 'client-wake-first-tick', {});
  b.enqueue('', 'client-wake-longtasks', {}); // an empty sessionId is skipped by the store
  b.flushNow();
  await flushTick();
  const snap = b.stats();
  assert.equal(snap.flushedOk, 3);
  assert.equal(snap.insertedShortfall, 2, 'max(0, batch.length - result.inserted)');
  assert.equal(snap.flushFailed, 0);
});

test('a non-object result (or one without a numeric inserted) never invents a shortfall', async () => {
  const timers = makeTimers();
  const results = [undefined, null, true, { inserted: undefined }, { inserted: '3' }, { rejected: true }];
  for (const result of results) {
    const laneStats = createEvidenceLaneStats();
    const b = createSessionDiagnosticBatcher({
      flush: () => {},
      flushEvidence: () => result,
      isEvidence: isEvidenceEvent,
      laneStats,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      batchMax: 1000,
      maxBuffer: 2000,
    });
    b.enqueue('s1', 'client-loaf-burst', {});
    b.flushNow();
    await flushTick();
    assert.equal(b.stats().flushedOk, 1, `resolved flush counts rows for ${JSON.stringify(result)}`);
    assert.equal(b.stats().insertedShortfall, 0, `no shortfall for ${JSON.stringify(result)}`);
  }
});

test('byEvent stays bounded to EVIDENCE_EVENTS and lastFailure is truncated to 120 chars', () => {
  const laneStats = createEvidenceLaneStats();
  laneStats.noteEnqueued('client-wake-first-tick');
  laneStats.noteEnqueued('some-future-chatty-event');
  laneStats.noteFlushed([{ event: 'some-future-chatty-event' }], { inserted: 1 });
  laneStats.noteFlushFailed([{}], new Error('x'.repeat(500)));
  const snap = laneStats.snapshot();
  assert.deepEqual(Object.keys(snap.byEvent).sort(), [...EVIDENCE_EVENTS].sort(), 'unknown names never create a key');
  assert.equal(snap.enqueued, 1, 'an unknown event name is ignored, not counted');
  assert.equal(snap.flushedOk, 1);
  assert.equal(snap.lastFailure.length, 120, 'the failure message is capped');
});

test('evidence-ring overflow counts every dropped row as droppedOverflow', () => {
  const timers = makeTimers();
  const laneStats = createEvidenceLaneStats();
  const b = createSessionDiagnosticBatcher({
    flush: () => {},
    flushEvidence: () => {},
    isEvidence: isEvidenceEvent,
    laneStats,
    evidenceCap: 64,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    batchMax: 1000,
    maxBuffer: 2000,
  });
  for (let i = 0; i < 70; i += 1) b.enqueue('s1', 'client-loaf-burst', { i });
  const snap = b.stats();
  assert.equal(snap.enqueued, 70);
  assert.equal(snap.droppedOverflow, 6, 'pushed (70) - cap (64); only the EVIDENCE ring counts here');
  assert.equal(snap.byEvent['client-loaf-burst'].enqueued, 70, 'byEvent counts pushes, not survivors');
});

test('the evidence warning path fires at most once per minute PER CLASS (injected clock)', () => {
  let t = 1_000;
  const lines = [];
  const warner = createEvidenceLaneWarner({
    log: (line) => lines.push(line),
    now: () => t,
    counters: () => ({ droppedOverflow: 6 }),
  });
  assert.equal(warner.warn('droppedOverflow', 'evidence overflow'), true, 'first occurrence warns');
  assert.equal(warner.warn('droppedOverflow', 'evidence overflow again'), false, 'suppressed inside the window');
  t += 59_999;
  assert.equal(warner.warn('droppedOverflow', 'evidence overflow third'), false, 'still inside the window');
  assert.equal(warner.warn('flushFailed', 'evidence flush failed'), true, 'a DIFFERENT class has its own window');
  t += 1;
  assert.equal(warner.warn('droppedOverflow', 'evidence overflow after 60s'), true, 'the window reopened');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^evidence overflow :: /, 'the warn carries the counters');
  assert.match(lines[0], /"droppedOverflow":6/);
});

test('non-evidence rows never touch the lane counters', () => {
  const timers = makeTimers();
  const laneStats = createEvidenceLaneStats();
  const regular = [];
  const b = createSessionDiagnosticBatcher({
    flush: (batch) => regular.push(batch),
    flushEvidence: () => {},
    isEvidence: isEvidenceEvent,
    laneStats,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    batchMax: 1000,
    maxBuffer: 2000,
    onDrop: () => {},
  });
  for (let i = 0; i < 2100; i += 1) b.enqueue('s1', 'frame-apply-slow', { i }); // maxBuffer + batchMax churn
  b.flushNow();
  assert.ok(regular.length >= 1, 'the regular path still flushes');
  assert.deepEqual([...new Set(regular.flat().map((row) => row.event))], ['frame-apply-slow'], 'only regular rows');
  assert.deepEqual(b.stats(), zeroSnapshot(), 'ordinary churn (drops included) leaves the lane counters at zero');
});

test('a batcher built WITHOUT laneStats behaves exactly as before and reports a zeroed snapshot', () => {
  const timers = makeTimers();
  const flushes = [];
  const b = createSessionDiagnosticBatcher({
    flush: (batch) => flushes.push(batch),
    flushEvidence: () => { throw new Error('evidence lane exploding must not be swallowed'); },
    isEvidence: isEvidenceEvent,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    evidenceCap: 4,
    batchMax: 1000,
    maxBuffer: 2000,
  });
  b.enqueue('s1', 'client-loaf-burst', { a: 1 });
  for (let i = 0; i < 6; i += 1) b.enqueue('s1', 'client-wake-first-tick', { i });
  assert.equal(b.evidencePendingCount(), 4, 'the ring still trims to its cap');
  b.flushNow(); // the injected throw is caught by the batcher, exactly as before — nothing escapes
  assert.equal(b.evidencePendingCount(), 4, 'the batch is still re-queued, unchanged');
  assert.deepEqual(b.stats(), zeroSnapshot(), 'no laneStats → a zeroed snapshot, never a throw');
  b.enqueue('s2', 'frame-apply-slow', {});
  b.flushForExit();
  assert.equal(flushes.length, 1, 'the regular path is unaffected');
});

test('server.js wires the counters onto the batcher and onto the session-diagnostics read model', () => {
  // Source-level because server.js is not requirable from a unit test (it boots a process). The
  // assertions are `includes(...)` on purpose: a `match` failure would dump the whole 63k-line file.
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const has = (needle, what) => assert.ok(source.includes(needle), `server.js must ${what}: ${needle}`);
  has('createEvidenceLaneStats()', 'construct the lane counters');
  has('laneStats: _evidenceLaneStats', 'hand them to createSessionDiagnosticBatcher');
  has('onEvidenceDrop', 'wire the evidence-ring drop path to a warning');
  const start = source.indexOf('async function apiDiagnosticsSessionDiagnostics(');
  assert.ok(start > 0, 'apiDiagnosticsSessionDiagnostics is still a top-level function');
  const rest = source.slice(start + 1);
  const end = rest.indexOf('\nasync function ');
  const body = end === -1 ? rest : rest.slice(0, end);
  assert.ok(body.includes('evidenceLane: _diagBatcher.stats()'), 'the read model must carry the counters (additively)');
  assert.ok(body.includes('ok: true'), 'and is otherwise unchanged');
});

test('createEvidenceRing keeps the newest rows and reports what it drops', () => {
  const drops = [];
  const ring = createEvidenceRing({ cap: 3, onDrop: (n) => drops.push(n) });
  for (let i = 0; i < 5; i += 1) ring.push({ i });
  assert.equal(ring.size(), 3);
  assert.deepEqual(drops, [1, 1]);
  assert.deepEqual(ring.drain().map((r) => r.i), [2, 3, 4]);
  assert.equal(ring.size(), 0);
  // requeue puts a failed batch back at the FRONT (oldest position) and re-trims to the cap.
  ring.requeue([{ i: 'failed-0' }, { i: 'failed-1' }]);
  ring.push({ i: 'new-0' });
  ring.push({ i: 'new-1' });
  assert.deepEqual(drops, [1, 1, 1]);
  assert.deepEqual(ring.drain().map((r) => r.i), ['failed-1', 'new-0', 'new-1']);
});
