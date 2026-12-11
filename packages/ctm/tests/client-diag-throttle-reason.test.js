'use strict';

// Hub side. Two claims, both about lib/client-diag-handler.js:
//
//   * The per-session diagnostic throttle is keyed by `details.reason` when that
// reason is a bounded token, so two DIFFERENT baseline resets inside one second are two rows
// while the same reason is still throttled. An absent or malformed reason falls back to exactly
// today's key (event + client + id).
//   * A `state-sync-baseline-reset` row keeps `priorSeq`, `keyframeInHand` and
// `requested` instead of dropping them.
//
// The producer shape used here is the real one: `resetFrameApplyState` in
// public/js/state-sync-client/parts/01-verify-frame.js emits
// `{event:'state-sync-baseline-reset', details:{reason, priorSeq, keyframeInHand, requested}}`.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createClientDiagHandler } = require('../lib/client-diag-handler');

// The harness from tests/client-diag-handler.test.js: one session ('s1'), a hand-cranked clock, and
// a capture of every stored diagnostic row.
function harness() {
  const session = {};
  let now = 1000;
  const records = [];
  const handle = createClientDiagHandler({
    getSession: (id) => (id === 's1' ? session : null),
    isSubscribed: (client, id) => (
      client?.subscribedSessions instanceof Set && client.subscribedSessions.has(id)
    ),
    recordDiagnostic: (id, event, details) => records.push({ id, event, details }),
    recordAuthority: () => {},
    routeLoafBurst: () => null,
    routeWakeFirstTick: () => null,
    now: () => now,
  });
  return {
    handle, session, records,
    advance: (ms) => { now += ms; },
    reset: (next) => { now = next; },
  };
}

function baselineReset(reason, extra = {}) {
  return {
    type: 'client-diag',
    id: 's1',
    event: 'state-sync-baseline-reset',
    details: {
      reason,
      priorSeq: 5190,
      keyframeInHand: false,
      requested: true,
      ...extra,
    },
  };
}

const WS = { clientId: 'c1' };

// ---------------------------------------------------------------------------------------------
// -- two different reasons inside one second are two rows
// ---------------------------------------------------------------------------------------------

test('two DIFFERENT reasons 10 ms apart are two rows (a snapshot-restore is no longer hidden)', () => {
  const h = harness();
  h.handle(WS, baselineReset('socket-generation'));
  h.advance(10);
  h.handle(WS, baselineReset('snapshot-restore'));
  assert.equal(h.records.length, 2, 'the second reason is stored, not throttled away');
  assert.deepEqual(h.records.map((row) => row.details.reason), ['socket-generation', 'snapshot-restore']);
  assert.ok(h.records.every((row) => row.event === 'client-state-sync-baseline-reset'));

  // A third reset at the same instant with a third reason is still a distinct row: an "at once"
  // burst must not be the only thing the page can report.
  h.handle(WS, baselineReset('l0-rehydrate'));
  assert.equal(h.records.length, 3);
});

test('the SAME reason inside 1000 ms is still throttled to one row (the original protection survives)', () => {
  const h = harness();
  h.handle(WS, baselineReset('snapshot-restore'));
  h.advance(999);
  h.handle(WS, baselineReset('snapshot-restore'));
  assert.equal(h.records.length, 1, 'the repeat is suppressed');
  h.advance(1);
  h.handle(WS, baselineReset('snapshot-restore'));
  assert.equal(h.records.length, 2, 'the window is the same 1000 ms as before');
});

test('the reason token only ever splits a key, never merges one -- another client and the global bucket stay separate', () => {
  const h = harness();
  h.handle({ clientId: 'c1' }, baselineReset('socket-generation'));
  h.handle({ clientId: 'c2' }, baselineReset('socket-generation'));
  assert.equal(h.records.length, 2, 'per-client keying is unchanged');
  // No socket at all: the documented shared bucket, still its own key.
  h.handle(null, baselineReset('socket-generation'));
  assert.equal(h.records.length, 3, 'the anon-shared bucket is still distinct');
});

// ---------------------------------------------------------------------------------------------
// -- malformed or absent reasons fall back to today's key
// ---------------------------------------------------------------------------------------------

test('a non-token reason falls back to today\'s event+client+id key (never a new row, never a throw)', () => {
  const cases = [
    ['empty', ''],
    ['spaces', 'snapshot restore'],
    ['uppercase', 'Snapshot-Restore'],
    ['over 48 chars', 'x'.repeat(49)],
    ['separators', 'snapshot/restore'],
    ['non-string', 42],
    ['object', { reason: 'snapshot-restore' }],
    ['array', ['snapshot-restore']],
  ];
  for (const [label, reason] of cases) {
    const h = harness();
    assert.doesNotThrow(() => {
      h.handle(WS, baselineReset(reason));
      h.advance(10);
      h.handle(WS, baselineReset(reason));
    }, `reason ${label} must not throw`);
    assert.equal(h.records.length, 1, `reason ${label} must throttle exactly like today`);
  }

  // A MISSING reason is the same fallback: still one row, still no crash.
  const h = harness();
  h.handle(WS, { type: 'client-diag', id: 's1', event: 'state-sync-baseline-reset', details: {} });
  h.advance(10);
  h.handle(WS, { type: 'client-diag', id: 's1', event: 'state-sync-baseline-reset', details: {} });
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0].details.reason, undefined);
});

test('a reason that is exactly 48 bounded characters is the longest token the key honours', () => {
  const fortyEight = 'a'.repeat(48);
  const h = harness();
  // Two 48-char reasons that differ only past the cap are the SAME token, so the second throttles.
  h.handle(WS, baselineReset(fortyEight));
  h.advance(10);
  h.handle(WS, baselineReset(fortyEight));
  assert.equal(h.records.length, 1, 'the cap is inclusive, not exclusive');

  // And the key space stays bounded: a burst of distinct reasons cannot grow the map past its cap.
  const burst = harness();
  for (let i = 0; i < 600; i += 1) {
    burst.handle(WS, baselineReset(`r${i}`));
  }
  assert.equal(burst.session._clientDiagAtByEvent.size, 512, 'MAX_DIAG_THROTTLE_KEYS still bounds the map');
  // The newest reason is still present (insertion order evicts the oldest first).
  burst.advance(10);
  burst.handle(WS, baselineReset('r599'));
  assert.equal(burst.records.length, 600, 'the most recent reason was not evicted');
});

// ---------------------------------------------------------------------------------------------
// -- the row keeps the three new fields
// ---------------------------------------------------------------------------------------------

test('a state-sync-baseline-reset row keeps reason, priorSeq, keyframeInHand and requested', () => {
  const h = harness();
  h.handle(WS, baselineReset('snapshot-restore', { priorSeq: 5190, keyframeInHand: false, requested: true }));
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0].id, 's1');
  assert.equal(h.records[0].event, 'client-state-sync-baseline-reset');
  assert.deepEqual(h.records[0].details, {
    reason: 'snapshot-restore',
    priorSeq: 5190,
    keyframeInHand: false,
    requested: true,
  });

  // The exemption has to be visible as a row too: a keyframe receipt says keyframeInHand true
  // requested false, and the counts are still numbers/bools (never the string "true").
  h.advance(1001);
  h.handle(WS, baselineReset('socket-generation', { priorSeq: 0, keyframeInHand: true, requested: false }));
  assert.equal(h.records.length, 2);
  assert.deepEqual(h.records[1].details, {
    reason: 'socket-generation',
    priorSeq: 0,
    keyframeInHand: true,
    requested: false,
  });
});

test('a non-finite priorSeq is dropped by the existing wire rule, and the row stays a bounded object', () => {
  const h = harness();
  // The generic detail rule (unchanged here) keeps a finite number, a boolean and a string
  // (cut to 120 chars), and DROPS a non-finite number. So an absurd `priorSeq` never reaches the
  // row, and nothing here grows a new allowance.
  h.handle(WS, baselineReset('snapshot-restore', { priorSeq: Infinity }));
  assert.deepEqual(h.records[0].details, {
    reason: 'snapshot-restore', keyframeInHand: false, requested: true,
  });

  // NaN and a non-number read the same as absent: the field is simply not in the row.
  h.advance(1001);
  h.handle(WS, baselineReset('snapshot-restore', { priorSeq: Number.NaN }));
  assert.equal('priorSeq' in h.records[1].details, false);

  // A priorSeq past the throttle window with an ordinary number -- including 0 -- is kept verbatim.
  h.advance(1001);
  h.handle(WS, baselineReset('snapshot-restore', { priorSeq: 0 }));
  assert.equal(h.records[2].details.priorSeq, 0);

  // The bound on the row itself is still the pre-existing one: at most 32 detail keys.
  h.advance(1001);
  const wide = {};
  for (let i = 0; i < 40; i += 1) wide[`k${i}`] = i;
  h.handle(WS, baselineReset('snapshot-restore', wide));
  assert.equal(Object.keys(h.records[3].details).length, 32, 'MAX_GENERIC_DETAIL_KEYS still bounds the row');
});

