// @test-inputs: ../lib/lane-review/reviewer-pick.js ../lib/lane-review/constants.js
'use strict';

// The warm/fresh decision TABLE, one row per reason:
// the reason set is closed (exactly `PICK_REASONS`, no accidental extra value);
// the PROPERTY test: over 10,000 random states, the pick never goes warm for another ticket,
// past the 50-minute window, or past the 200k context ceiling.
//
// The rule is PURE (`lib/lane-review/reviewer-pick.js`): no I/O, no clock, no store — so the whole
// contract is a table plus a generator, with nothing to stand up.

const test = require('node:test');
const assert = require('node:assert/strict');

const { pickReviewer, PICK_REASONS, contextTokens } = require('../lib/lane-review/reviewer-pick');
const { REVIEWER_WARM_MS, REVIEWER_CONTEXT_MAX } = require('../lib/lane-review/constants');

const NOW = Date.parse('2026-11-27T12:00:00.000Z');
const TICKET = 'tkt_lane_1';
const WORKER = 'sess-reviewer-warm';

/** A prior review row of THIS ticket, carrying the reviewer's session id. */
function priorReview(over = {}) {
  return { id: 'frv_1', ticketId: TICKET, round: 1, head: 'a'.repeat(40), workerCtmSessionId: WORKER, ...over };
}

/** A resumable worker row: terminal, completed, claude. */
function priorWorkerRow(over = {}) {
  return {
    ctm_session_id: WORKER,
    terminal_at: '2026-11-27T11:59:00.000Z',
    terminal_status: 'completed',
    agent: 'claude',
    hidden_at: null,
    ...over,
  };
}

/** The reviewer's newest usage call: a small, fresh one. */
function lastCall(over = {}) {
  return { ts: NOW - 60_000, input: 10, cache_read: 60_000, cache_write_5m: 0, cache_write_1h: 0, model: 'claude-opus-4-5', ...over };
}

/** The base state that picks WARM — each case perturbs exactly one field. */
function state(over = {}) {
  return {
    ticketId: TICKET,
    priorReviews: [priorReview()],
    priorWorkerRow: priorWorkerRow(),
    lastCall: lastCall(),
    nowMs: NOW,
    warmEnabled: true,
    laneEnded: false,
    ...over,
  };
}

// ===================================================================================================
// The reason table
// ===================================================================================================

/** Each row: a label, the perturbed state, and the expected `{mode, reason}`. */
const TABLE = [
  ['the whole warm state is warm', state(), { mode: 'warm', reason: 'warm' }],
  ['warmEnabled:false is warm_disabled', state({ warmEnabled: false }), { mode: 'fresh', reason: 'warm_disabled' }],
  ['no prior review is no_prior', state({ priorReviews: [] }), { mode: 'fresh', reason: 'no_prior' }],
  ['a prior review with no worker id is no_prior', state({ priorReviews: [priorReview({ workerCtmSessionId: null })] }), { mode: 'fresh', reason: 'no_prior' }],
  ['another ticket\'s reviewer is other_lane', state({ priorReviews: [priorReview({ ticketId: 'tkt_other' })] }), { mode: 'fresh', reason: 'other_lane' }],
  ['a missing worker row is not_resumable', state({ priorWorkerRow: null }), { mode: 'fresh', reason: 'not_resumable' }],
  ['a worker row for a DIFFERENT session is not_resumable', state({ priorWorkerRow: priorWorkerRow({ ctm_session_id: 'sess-someone-else' }) }), { mode: 'fresh', reason: 'not_resumable' }],
  ['a non-terminal worker row is not_resumable', state({ priorWorkerRow: priorWorkerRow({ terminal_at: null }) }), { mode: 'fresh', reason: 'not_resumable' }],
  ['a FAILED worker row is not_resumable', state({ priorWorkerRow: priorWorkerRow({ terminal_status: 'failed' }) }), { mode: 'fresh', reason: 'not_resumable' }],
  ['a non-claude worker row is not_resumable', state({ priorWorkerRow: priorWorkerRow({ agent: 'dsh' }) }), { mode: 'fresh', reason: 'not_resumable' }],
  ['a hidden worker row is hidden', state({ priorWorkerRow: priorWorkerRow({ hidden_at: '2026-11-27T11:00:00.000Z' }) }), { mode: 'fresh', reason: 'hidden' }],
  ['a lane that already ended is lane_ended', state({ laneEnded: true }), { mode: 'fresh', reason: 'lane_ended' }],
  ['a missing last call is cache_lapsed', state({ lastCall: null }), { mode: 'fresh', reason: 'cache_lapsed' }],
  ['a torn last-call timestamp is cache_lapsed', state({ lastCall: lastCall({ ts: 'not-a-number' }) }), { mode: 'fresh', reason: 'cache_lapsed' }],
  ['exactly at the 50-minute edge is still warm', state({ lastCall: lastCall({ ts: NOW - REVIEWER_WARM_MS }) }), { mode: 'warm', reason: 'warm' }],
  ['one ms past the 50-minute window is cache_lapsed', state({ lastCall: lastCall({ ts: NOW - REVIEWER_WARM_MS - 1 }) }), { mode: 'fresh', reason: 'cache_lapsed' }],
  ['a missing clock is cache_lapsed', state({ nowMs: undefined }), { mode: 'fresh', reason: 'cache_lapsed' }],
  ['exactly at the 200k ceiling is still warm', state({ lastCall: lastCall({ input: REVIEWER_CONTEXT_MAX, cache_read: 0 }) }), { mode: 'warm', reason: 'warm' }],
  ['one token over the 200k ceiling is context_cap', state({ lastCall: lastCall({ input: REVIEWER_CONTEXT_MAX + 1, cache_read: 0 }) }), { mode: 'fresh', reason: 'context_cap' }],
  ['the ceiling sums all four context columns', state({ lastCall: lastCall({ input: 100_000, cache_read: 100_000, cache_write_5m: 1 }) }), { mode: 'fresh', reason: 'context_cap' }],
];

for (const [label, input, expected] of TABLE) {
  test(`${label}`, () => {
    const pick = pickReviewer(input);
    assert.equal(pick.mode, expected.mode, `${label}: mode`);
    assert.equal(pick.reason, expected.reason, `${label}: reason`);
    if (pick.mode === 'warm') assert.equal(pick.workerCtmSessionId, WORKER, `${label}: the resumed session is named`);
    else assert.equal(pick.workerCtmSessionId, null, `${label}: a fresh pick names no session`);
  });
}

test('the warm pick names the PRIOR reviewer session id, not a new one', () => {
  const pick = pickReviewer(state({ priorReviews: [priorReview({ workerCtmSessionId: 'sess-xyz' })], priorWorkerRow: priorWorkerRow({ ctm_session_id: 'sess-xyz' }) }));
  assert.deepEqual(pick, { mode: 'warm', reason: 'warm', workerCtmSessionId: 'sess-xyz' });
});

test('rule ORDER — warmEnabled:false wins over every other defect (order, not just the outcome)', () => {
  const pick = pickReviewer(state({ warmEnabled: false, priorReviews: [], priorWorkerRow: null, lastCall: null, laneEnded: true }));
  assert.equal(pick.reason, 'warm_disabled');
});

test('rule ORDER — other_lane wins over the worker/hidden/clock defects of the same row', () => {
  const pick = pickReviewer(state({ priorReviews: [priorReview({ ticketId: 'tkt_other', workerCtmSessionId: 'sess-other' })], priorWorkerRow: null, lastCall: null }));
  assert.equal(pick.reason, 'other_lane');
});

test('rule ORDER — a hidden row wins over a lapsed clock (the row is unreadable, not merely cold)', () => {
  const pick = pickReviewer(state({ priorWorkerRow: priorWorkerRow({ hidden_at: '2026-11-27T11:00:00.000Z' }), lastCall: null }));
  assert.equal(pick.reason, 'hidden');
});

// ===================================================================================================
// The reason vocabulary is closed
// ===================================================================================================

test('PICK_REASONS is the whole vocabulary and every member is reachable', () => {
  assert.deepEqual(PICK_REASONS, ['no_prior', 'warm_disabled', 'other_lane', 'not_resumable', 'hidden', 'cache_lapsed', 'context_cap', 'lane_ended', 'warm']);

  const seen = new Set(TABLE.map(([, input]) => pickReviewer(input).reason));
  // Every non-'warm' reason the table does not otherwise reach is produced by an explicit state below.
  seen.add(pickReviewer(state({ priorReviews: [priorReview({ workerCtmSessionId: null })] })).reason);
  for (const reason of PICK_REASONS) {
    assert.equal(seen.has(reason), true, `the table exercises ${reason}`);
  }
  assert.equal(PICK_REASONS.length, seen.size, 'no reason is left unexercised and none is invented');
});

test('the answer carries EXACTLY the three documented fields', () => {
  for (const [, input] of TABLE) {
    assert.deepEqual(Object.keys(pickReviewer(input)).sort(), ['mode', 'reason', 'workerCtmSessionId']);
  }
  assert.deepEqual(Object.keys(pickReviewer({})).sort(), ['mode', 'reason', 'workerCtmSessionId'], 'even a degenerate input answers in shape');
});

test('an empty input is warm_disabled (the flag defaults to "not enabled" at this pure layer)', () => {
  assert.deepEqual(pickReviewer({}), { mode: 'fresh', reason: 'warm_disabled', workerCtmSessionId: null });
  assert.deepEqual(pickReviewer(), { mode: 'fresh', reason: 'warm_disabled', workerCtmSessionId: null });
});

// ===================================================================================================
// The property test — 10,000 random states
// ===================================================================================================

/** A small seeded PRNG (mulberry32) so a failure is reproducible from its seed. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickFrom(list, rand) {
  return list[Math.floor(rand() * list.length)];
}

test('over 10,000 random states the pick NEVER goes warm for another ticket, past the window, or past the ceiling', () => {
  const rand = rng(0x5eed);
  let warm = 0;
  let fresh = 0;

  for (let i = 0; i < 10_000; i += 1) {
    const sameTicket = rand() < 0.85;
    const ticketId = TICKET;
    const priorTicket = sameTicket ? TICKET : 'tkt_other';
    const workerId = rand() < 0.9 ? WORKER : null;
    const ageMs = Math.floor(rand() * (REVIEWER_WARM_MS * 2)) - 60_000;
    const ctxTotal = Math.floor(rand() * (REVIEWER_CONTEXT_MAX * 1.5));
    const call = {
      ts: NOW - ageMs,
      input: ctxTotal,
      cache_read: 0,
      cache_write_5m: 0,
      cache_write_1h: 0,
    };
    const row = rand() < 0.9
      ? {
        ctm_session_id: workerId || WORKER,
        terminal_at: rand() < 0.9 ? '2026-11-27T11:59:00.000Z' : null,
        terminal_status: rand() < 0.9 ? 'completed' : 'failed',
        agent: rand() < 0.9 ? 'claude' : 'dsh',
        hidden_at: rand() < 0.1 ? '2026-11-27T11:00:00.000Z' : null,
      }
      : null;
    const input = {
      ticketId,
      priorReviews: rand() < 0.9 ? [{ ticketId: priorTicket, workerCtmSessionId: workerId }] : [],
      priorWorkerRow: row,
      lastCall: rand() < 0.9 ? call : null,
      nowMs: NOW,
      warmEnabled: rand() < 0.8,
      laneEnded: rand() < 0.1,
    };

    const pick = pickReviewer(input);
    assert.equal(PICK_REASONS.includes(pick.reason), true, `iteration ${i}: unknown reason ${pick.reason}`);

    if (pick.mode === 'warm') {
      warm += 1;
      // The three invariants the property test pins.
      assert.equal(sameTicket, true, `iteration ${i}: warmed for ANOTHER ticket`);
      assert.equal(workerId, WORKER, `iteration ${i}: warmed with no worker id`);
      assert.notEqual(row, null, `iteration ${i}: warmed with no worker row`);
      assert.ok(ageMs <= REVIEWER_WARM_MS, `iteration ${i}: warmed at age ${ageMs}ms > ${REVIEWER_WARM_MS}ms`);
      assert.ok(contextTokens(call) <= REVIEWER_CONTEXT_MAX, `iteration ${i}: warmed at ctx ${contextTokens(call)} > ${REVIEWER_CONTEXT_MAX}`);
      assert.equal(input.warmEnabled, true, `iteration ${i}: warmed with the flag off`);
      assert.equal(input.laneEnded, false, `iteration ${i}: warmed on an ended lane`);
      assert.equal(pick.reason, 'warm');
      assert.equal(pick.workerCtmSessionId, WORKER);
    } else {
      fresh += 1;
      assert.notEqual(pick.reason, 'warm', `iteration ${i}: a warm reason on a fresh mode`);
      assert.equal(pick.workerCtmSessionId, null, `iteration ${i}: a fresh pick names a session`);
    }
  }

  // The generator must actually exercise both branches (a degenerate run would prove nothing).
  assert.ok(warm > 500, `expected a real warm sample, got ${warm}`);
  assert.ok(fresh > 500, `expected a real fresh sample, got ${fresh}`);
});

test('the boundary is EXCLUSIVE on lateness and INCLUSIVE on the ceiling', () => {
  // A single deterministic sweep around each boundary: 2000 states, ±1000 around each edge.
  for (let delta = -1000; delta <= 1000; delta += 1) {
    const warmEdge = pickReviewer(state({ lastCall: lastCall({ ts: NOW - REVIEWER_WARM_MS - delta }) }));
    assert.equal(warmEdge.mode, delta <= 0 ? 'warm' : 'fresh', `warm window at delta ${delta}`);
    const capEdge = pickReviewer(state({ lastCall: lastCall({ input: REVIEWER_CONTEXT_MAX + delta, cache_read: 0 }) }));
    assert.equal(capEdge.mode, delta <= 0 ? 'warm' : 'fresh', `context ceiling at delta ${delta}`);
  }
});

test('contextTokens sums exactly the four columns, and a torn counter reads as 0', () => {
  assert.equal(contextTokens({ input: 1, cache_read: 2, cache_write_5m: 3, cache_write_1h: 4 }), 10);
  assert.equal(contextTokens({ input: '7', cache_read: null }), 7);
  assert.equal(contextTokens({ input: 'nope', cache_read: undefined }), 0);
  assert.equal(contextTokens(null), 0);
});
