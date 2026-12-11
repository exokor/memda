'use strict';

// The per-reason
// counters behind perf-summary.broadcast.byReason. The scripted sequences below mirror exactly
// what server.js's broadcastSessionList/_doBroadcastSessionList/_finishBroadcast record.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createBroadcastReasonStats,
  getBroadcastReasonStats,
  resetBroadcastReasonStats,
  MAX_REASON_KEYS,
  OTHER_REASON,
  UNSPECIFIED_REASON,
} = require('../lib/broadcast-reason-stats');

function assertInvariants(byReason) {
  for (const [reason, counts] of Object.entries(byReason)) {
    assert.equal(
      counts.calls,
      counts.suppressed + counts.coalesced + counts.flushes,
      `reason ${reason}: calls === suppressed + coalesced + flushes`,
    );
    assert.equal(
      counts.flushes,
      counts.serialized + counts.elided,
      `reason ${reason}: flushes === serialized + elided`,
    );
  }
}

test('a scripted sequence leaves calls === suppressed + coalesced + flushes and flushes === serialized + elided', () => {
  const stats = createBroadcastReasonStats({ enabled: () => true });

  // Immediate flush that serialized (`broadcastSessionList(true, {reason})` → _finishBroadcast).
  stats.noteCall('session-create');
  stats.noteFlush('session-create', false);

  // One debounce window: three invocations — the first arms the 200 ms timer, the other two ride
  // it, and the caller that armed it owns the single flush.
  stats.noteCall('token-summary'); // arms the window
  stats.noteCall('token-summary'); stats.noteCoalesced('token-summary'); // rode it
  stats.noteCall('token-summary'); stats.noteCoalesced('token-summary'); // rode it
  stats.noteFlush('token-summary', true); // elided: signature unchanged

  // A second window that did serialize.
  stats.noteCall('token-summary');
  stats.noteFlush('token-summary', false);

  // Suppressed: restore in progress / deferred-restore depth > 0.
  stats.noteCall('model-sync');
  stats.noteSuppressed('model-sync');

  // The sliced build's own re-run is a call AND a flush.
  stats.noteCall('rerun');
  stats.noteFlush('rerun', false);

  const { byReason } = stats.snapshot();
  assertInvariants(byReason);

  // A reason with ≥1 serialized (non-elided) flush also carries `notElided`/`dispositions`.
  // These calls pass no `detail`, so both record the `'unknown'` key.
  assert.deepEqual(byReason['session-create'], { calls: 1, suppressed: 0, coalesced: 0, flushes: 1, serialized: 1, elided: 0,
    notElided: { unknown: 1 }, dispositions: { unknown: 1 } });
  assert.deepEqual(byReason['token-summary'], { calls: 4, suppressed: 0, coalesced: 2, flushes: 2, serialized: 1, elided: 1,
    notElided: { unknown: 1 }, dispositions: { unknown: 1 } });
  assert.deepEqual(byReason['model-sync'], { calls: 1, suppressed: 1, coalesced: 0, flushes: 0, serialized: 0, elided: 0 });
  assert.deepEqual(byReason['rerun'], { calls: 1, suppressed: 0, coalesced: 0, flushes: 1, serialized: 1, elided: 0,
    notElided: { unknown: 1 }, dispositions: { unknown: 1 } });
});

test('an all-elided run leaves flushes === elided with nothing serialized', () => {
  const stats = createBroadcastReasonStats({ enabled: () => true });
  for (let i = 0; i < 5; i += 1) {
    stats.noteCall('landing-changed');
    stats.noteFlush('landing-changed', true);
  }
  const { byReason } = stats.snapshot();
  assertInvariants(byReason);
  assert.deepEqual(byReason['landing-changed'], { calls: 5, suppressed: 0, coalesced: 0, flushes: 5, serialized: 0, elided: 5 });
});

test('a missing or non-string reason counts under `unspecified`', () => {
  const stats = createBroadcastReasonStats({ enabled: () => true });
  stats.noteCall();
  stats.noteCall(undefined);
  stats.noteCall(null);
  stats.noteCall(42);
  stats.noteCall('');
  stats.noteSuppressed(undefined);
  stats.noteSuppressed(null);
  stats.noteSuppressed(42);
  stats.noteSuppressed('');
  stats.noteSuppressed(UNSPECIFIED_REASON);
  stats.noteCall(UNSPECIFIED_REASON);
  stats.noteFlush(undefined, false);
  const { byReason } = stats.snapshot();
  assertInvariants(byReason);
  assert.equal(byReason[UNSPECIFIED_REASON].calls, 6);
  assert.equal(byReason[UNSPECIFIED_REASON].suppressed, 5);
  assert.equal(byReason[UNSPECIFIED_REASON].flushes, 1);
  assert.deepEqual(Object.keys(byReason), [UNSPECIFIED_REASON], 'no empty-string or null key is ever created');
});

test('the reason map is bounded at MAX_REASON_KEYS, with the overflow folded into `_other`', () => {
  const stats = createBroadcastReasonStats({ enabled: () => true });
  const total = MAX_REASON_KEYS + 50;
  for (let i = 0; i < total; i += 1) {
    stats.noteCall(`reason-${i}`);
    stats.noteFlush(`reason-${i}`, false);
  }
  const { byReason } = stats.snapshot();
  assert.ok(Object.keys(byReason).length <= MAX_REASON_KEYS, `key count ${Object.keys(byReason).length} exceeds ${MAX_REASON_KEYS}`);
  assert.ok(byReason[OTHER_REASON], 'overflow lands in _other');
  // One slot is always held back for `_other`, so exactly that many calls overflow.
  assert.equal(byReason[OTHER_REASON].calls, total - (MAX_REASON_KEYS - 1));
  assert.equal(byReason[OTHER_REASON].flushes, total - (MAX_REASON_KEYS - 1));
  assertInvariants(byReason);
});

test('CTM_PERF_ATTRIBUTION=0 records nothing and exposes { byReason: {} }', () => {
  const previous = process.env.CTM_PERF_ATTRIBUTION;
  process.env.CTM_PERF_ATTRIBUTION = '0';
  try {
    // Default gate (lib/env-flags.js boolFlag) — the same one server.js uses.
    const gated = createBroadcastReasonStats();
    gated.noteCall('session-create');
    gated.noteFlush('session-create', false);
    gated.noteSuppressed('session-create');
    gated.noteCoalesced('session-create');
    assert.deepEqual(gated.snapshot(), { byReason: {} }, 'nothing is recorded or exposed while attribution is off');
    assert.equal(gated.isOn(), false);
  } finally {
    if (previous === undefined) delete process.env.CTM_PERF_ATTRIBUTION;
    else process.env.CTM_PERF_ATTRIBUTION = previous;
  }
});

test('CTM_PERF_ATTRIBUTION is on by default in source', () => {
  const previous = process.env.CTM_PERF_ATTRIBUTION;
  delete process.env.CTM_PERF_ATTRIBUTION;
  try {
    const stats = createBroadcastReasonStats();
    assert.equal(stats.isOn(), true);
    stats.noteCall('session-create');
    assert.equal(stats.snapshot().byReason['session-create'].calls, 1);
  } finally {
    if (previous === undefined) delete process.env.CTM_PERF_ATTRIBUTION;
    else process.env.CTM_PERF_ATTRIBUTION = previous;
  }
});

test('the process-wide instance is what getBroadcastReasonStats() exposes', () => {
  resetBroadcastReasonStats();
  assert.deepEqual(getBroadcastReasonStats(), { byReason: {} });
  resetBroadcastReasonStats();
});

// ---- (measurement only): per-reason notElided/dispositions partition serialized ----
const sumValues = (obj) => Object.values(obj || {}).reduce((total, n) => total + n, 0);

test('notElided and dispositions each sum to serialized for every reason', () => {
  const stats = createBroadcastReasonStats({ enabled: () => true });

  stats.noteCall('reason-a');
  stats.noteFlush('reason-a', false, { cause: 'fresh', disposition: 'delivered' });
  stats.noteFlush('reason-a', false, { cause: 'count', disposition: 'delivered' });
  stats.noteCall('reason-a');
  stats.noteFlush('reason-a', true);

  stats.noteCall('reason-b');
  stats.noteFlush('reason-b', false); // no detail → 'unknown'

  stats.noteCall('reason-c');
  stats.noteCall('reason-c');
  stats.noteFlush('reason-c', true); // elided only → neither map is created

  const { byReason } = stats.snapshot();
  for (const [reason, counts] of Object.entries(byReason)) {
    assert.equal(sumValues(counts.notElided), counts.serialized, `reason ${reason}: sum(notElided) === serialized`);
    assert.equal(sumValues(counts.dispositions), counts.serialized, `reason ${reason}: sum(dispositions) === serialized`);
  }

  assert.deepEqual(byReason['reason-a'].notElided, { fresh: 1, count: 1 });
  assert.deepEqual(byReason['reason-a'].dispositions, { delivered: 2 });
  assert.deepEqual(byReason['reason-b'].notElided, { unknown: 1 });
  assert.deepEqual(byReason['reason-b'].dispositions, { unknown: 1 });
  assert.equal(byReason['reason-c'].notElided, undefined, 'an all-elided reason has no cause map');
  assert.equal(byReason['reason-c'].dispositions, undefined, 'an all-elided reason has no disposition map');
});

test('a missing, blank or non-string cause/disposition folds to `unknown`', () => {
  const stats = createBroadcastReasonStats({ enabled: () => true });
  stats.noteFlush('r', false, { cause: '', disposition: null });
  stats.noteFlush('r', false, { cause: 'rows-memo' });
  const { byReason } = stats.snapshot();
  assert.deepEqual(byReason.r.notElided, { unknown: 1, 'rows-memo': 1 });
  assert.deepEqual(byReason.r.dispositions, { unknown: 2 });
  assert.equal(sumValues(byReason.r.notElided), byReason.r.serialized);
  assert.equal(sumValues(byReason.r.dispositions), byReason.r.serialized);
});
