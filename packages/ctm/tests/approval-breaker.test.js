'use strict';

// A logged, TTL-bounded, token-bucket breaker — never a bare cooldown window
// and never the deleted `_rememberFailedTransition` latch.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createApprovalBreaker } = require('../lib/approval-breaker');

function harness(overrides = {}) {
  const logs = [];
  const records = [];
  let clock = 1000;
  const breaker = createApprovalBreaker({
    ttlMs: 1000,
    bucket: { capacity: 3, refillMs: 10000 },
    now: () => clock,
    log: (line) => logs.push(line),
    record: (evt) => records.push(evt),
    ...overrides,
  });
  return {
    breaker, logs, records,
    advance: (ms) => { clock += ms; },
  };
}

test('three pre-write failures never open the breaker — allow() stays ok, no log/record', () => {
  const { breaker, logs, records } = harness();
  for (let i = 0; i < 3; i++) {
    const gate = breaker.allow('sess-1', 'prompt-1');
    assert.equal(gate.ok, true, `attempt ${i + 1} should still be allowed`);
  }
  assert.equal(breaker.state('sess-1', 'prompt-1').state, 'closed');
  assert.equal(logs.length, 0, 'no state transition happened, so nothing should log');
  assert.equal(records.length, 0);
});

test('open() only after a sent/unknown+unverified delivery, logs one line, records one event', () => {
  const { breaker, logs, records } = harness();
  const state = breaker.open('sess-2', 'prompt-2', 'transition_unverified');
  assert.equal(state.state, 'open');
  assert.equal(state.reasonCode, 'transition_unverified');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[approval-breaker] session=sess-2 prompt=prompt-2 closed→open reason=transition_unverified until=\d+$/);
  assert.equal(records.length, 1);
  assert.equal(records[0].event, 'breaker');
  assert.equal(records[0].reasonCode, 'transition_unverified');
  assert.equal(records[0].promptId, 'prompt-2');
});

test('the next detection while open returns reasonCode breaker_open', () => {
  const { breaker } = harness();
  breaker.open('sess-3', 'prompt-3', 'transition_unverified');
  const gate = breaker.allow('sess-3', 'prompt-3');
  assert.equal(gate.ok, false);
  assert.equal(gate.reasonCode, 'breaker_open');
});

test('after TTL it half-opens and exactly one probe is allowed', () => {
  const { breaker, advance } = harness();
  breaker.open('sess-4', 'prompt-4', 'transition_unverified');
  advance(999);
  assert.equal(breaker.allow('sess-4', 'prompt-4').ok, false, 'still inside the TTL window');
  advance(2);
  const first = breaker.allow('sess-4', 'prompt-4');
  assert.equal(first.ok, true, 'the TTL has elapsed — one probe is allowed');
  assert.equal(breaker.state('sess-4', 'prompt-4').state, 'half_open');
  const second = breaker.allow('sess-4', 'prompt-4');
  assert.equal(second.ok, false, 'a second concurrent probe is not allowed while the first is in flight');
});

test('succeed() closes the breaker and refills the bucket, logging the transition', () => {
  const { breaker, logs, records } = harness();
  breaker.open('sess-5', 'prompt-5', 'transition_unverified');
  logs.length = 0; records.length = 0;
  const state = breaker.succeed('sess-5', 'prompt-5');
  assert.equal(state.state, 'closed');
  assert.equal(state.tokens, 3);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /open→closed/);
  assert.equal(records.length, 1);
});

test('reset() by human/ttl/new_prompt closes the breaker and logs the reason', () => {
  const { breaker, logs } = harness();
  breaker.open('sess-6', 'prompt-6', 'transition_unverified');
  logs.length = 0;
  const state = breaker.reset('sess-6', 'prompt-6', 'human');
  assert.equal(state.state, 'closed');
  assert.match(logs[0], /reason=reset_human/);
});

test('token bucket: capacity is bounded — the (capacity+1)th allow() in one instant is refused as bucket_empty', () => {
  const { breaker } = harness({ bucket: { capacity: 2, refillMs: 10000 } });
  assert.equal(breaker.allow('sess-7', 'prompt-7').ok, true);
  assert.equal(breaker.allow('sess-7', 'prompt-7').ok, true);
  const third = breaker.allow('sess-7', 'prompt-7');
  assert.equal(third.ok, false);
  assert.equal(third.reasonCode, 'bucket_empty');
});

test('token bucket refills over time (1 token per refillMs elapsed)', () => {
  const { breaker, advance } = harness({ bucket: { capacity: 1, refillMs: 500 } });
  assert.equal(breaker.allow('sess-8', 'prompt-8').ok, true);
  assert.equal(breaker.allow('sess-8', 'prompt-8').ok, false, 'bucket empty immediately after');
  advance(500);
  assert.equal(breaker.allow('sess-8', 'prompt-8').ok, true, 'one refill interval later, a token is available again');
});

test('forgetSession() clears every (session, promptId) row for that session only', () => {
  const { breaker } = harness();
  breaker.open('sess-9', 'prompt-a', 'transition_unverified');
  breaker.open('sess-9', 'prompt-b', 'transition_unverified');
  breaker.open('sess-10', 'prompt-c', 'transition_unverified');
  breaker.forgetSession('sess-9');
  assert.equal(breaker.state('sess-9', 'prompt-a').state, 'closed');
  assert.equal(breaker.state('sess-9', 'prompt-b').state, 'closed');
  assert.equal(breaker.state('sess-10', 'prompt-c').state, 'open', 'a different session must be untouched');
});

test('snapshot() returns every known row', () => {
  const { breaker } = harness();
  breaker.open('sess-11', 'prompt-x', 'transition_unverified');
  breaker.allow('sess-12', 'prompt-y');
  const rows = breaker.snapshot();
  assert.equal(rows.length, 2);
});

test('a new promptId for the same session is a fresh, closed row (no cross-prompt leakage)', () => {
  const { breaker } = harness();
  breaker.open('sess-13', 'prompt-old', 'transition_unverified');
  assert.equal(breaker.allow('sess-13', 'prompt-new').ok, true);
  assert.equal(breaker.state('sess-13', 'prompt-new').state, 'closed');
});

// The breaker is keyed by (sessionId,
// promptId), but the broker dedupes by episodeKey (which folds in
// humanInputGeneration + a recurrence suffix) — so two concurrent episodes
// for the exact same prompt can both call breaker.open() on the SAME row
// (lib/pty-approval-scheduler.js's post-episode breaker call). open() must
// be idempotent while the row is already open: no untilMs extension, no
// attempts/bucket inflation, still logged+recorded (as a distinct
// open_duplicate event), and the existing state returned.
test('open() is idempotent while already open: a duplicate open() (two concurrent episode keys racing the same prompt) never extends untilMs or bumps attempts', () => {
  const { breaker, logs, records } = harness();
  const first = breaker.open('sess-14', 'prompt-14', 'transition_unverified');
  assert.equal(first.attempts, 1);
  const untilMsAfterFirst = first.untilMs;

  logs.length = 0; records.length = 0;
  const second = breaker.open('sess-14', 'prompt-14', 'transition_unverified');
  assert.equal(second.state, 'open');
  assert.equal(second.attempts, 1, 'a duplicate open() must not bump attempts');
  assert.equal(second.untilMs, untilMsAfterFirst, 'a duplicate open() must not extend the TTL window');
  assert.equal(logs.length, 1, 'the duplicate is still logged');
  assert.match(logs[0], /open→open reason=open_duplicate/);
  assert.equal(records.length, 1, 'the duplicate is still recorded');
  assert.equal(records[0].reasonCode, 'open_duplicate');

  // A third, later open() call (e.g. a third racing episode) is likewise a
  // no-op on the already-open row.
  const third = breaker.open('sess-14', 'prompt-14', 'transition_unverified');
  assert.equal(third.attempts, 1);
  assert.equal(third.untilMs, untilMsAfterFirst);

  // A human reset() after the duplicate-open race is honoured (not
  // re-extended or otherwise blocked by the duplicate bookkeeping above).
  const resetState = breaker.reset('sess-14', 'prompt-14', 'human');
  assert.equal(resetState.state, 'closed');
  assert.equal(resetState.attempts, 0);
  assert.equal(breaker.allow('sess-14', 'prompt-14').ok, true, 'closed after reset — a fresh attempt is allowed');
});

test('open() on a half_open row whose probe just failed transitions normally (not treated as a duplicate)', () => {
  const { breaker, advance } = harness();
  breaker.open('sess-15', 'prompt-15', 'transition_unverified');
  advance(1001); // past the 1000ms test TTL — allow() would report half_open
  assert.equal(breaker.allow('sess-15', 'prompt-15').ok, true, 'the TTL elapsed; one probe is allowed');
  assert.equal(breaker.state('sess-15', 'prompt-15').state, 'half_open');

  // The probe itself failed -> the caller opens the breaker again. This is
  // a REAL new failure, not a duplicate, so it must extend the TTL and bump
  // attempts normally.
  const reopened = breaker.open('sess-15', 'prompt-15', 'transition_unverified');
  assert.equal(reopened.state, 'open');
  assert.equal(reopened.attempts, 2, 'a genuine re-open after a failed half_open probe bumps attempts');
});

// ---------------------------------------------------------------------------
// lib/approval-breaker.js once shipped with two
// literal NUL bytes (the composite-key separator) written as raw bytes, so git
// classified the file as BINARY and no reviewer ever saw its diff.
// ---------------------------------------------------------------------------

test('no source file under lib/ contains a NUL byte (git would treat it as binary and hide its diff)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const libDir = path.join(__dirname, '..', 'lib');
  const offenders = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.js')) continue;
      if (fs.readFileSync(full).includes(0x00)) offenders.push(path.relative(libDir, full));
    }
  })(libDir);
  assert.deepEqual(offenders, [], `NUL byte(s) in lib/: ${offenders.join(', ')}`);
});

test('the breaker still keys on (sessionId, promptId) as distinct rows after the separator change', () => {
  const { breaker } = harness();
  breaker.open('sess-nul', 'prompt-a', 'transition_unverified');
  assert.equal(breaker.state('sess-nul', 'prompt-a').state, 'open');
  assert.equal(breaker.state('sess-nul', 'prompt-b').state, 'closed');
  assert.equal(breaker.state('sess-nul2', 'prompt-a').state, 'closed');
  breaker.forgetSession('sess-nul');
  assert.equal(breaker.state('sess-nul', 'prompt-a').state, 'closed', 'forgetSession still prefix-matches');
});

// ---------------------------------------------------------------------------
// Breaker log lines use the same 8-char id slices as every other
// [approval-*] line.
// ---------------------------------------------------------------------------

test('breaker log lines slice sessionId/promptId to 8 chars', () => {
  const { breaker, logs } = harness();
  breaker.open('session-abcdefghijklmnop', 'prompt-abcdefghijklmnop', 'transition_unverified');
  assert.match(logs[0], /session=session- prompt=prompt-a/);
  assert.ok(!logs[0].includes('ijklmnop'), `full ids must not appear: ${logs[0]}`);
});

// ---------------------------------------------------------------------------
// A classified detection that never reaches a
// delivery attempt must NOT burn a bucket token. peek() answers the gate
// without spending; allow() spends.
// ---------------------------------------------------------------------------

test('peek() never consumes a token — three peeks leave a 3-token bucket full', () => {
  const { breaker } = harness({ bucket: { capacity: 3, refillMs: 10000 } });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(breaker.peek('sess-peek', 'prompt-peek').ok, true, `peek ${i + 1} must pass`);
  }
  assert.equal(breaker.state('sess-peek', 'prompt-peek').tokens, 3, 'peeks must not spend tokens');
  // …and the bucket is still good for three real attempts.
  assert.equal(breaker.allow('sess-peek', 'prompt-peek').ok, true);
  assert.equal(breaker.allow('sess-peek', 'prompt-peek').ok, true);
  assert.equal(breaker.allow('sess-peek', 'prompt-peek').ok, true);
  assert.equal(breaker.allow('sess-peek', 'prompt-peek').reasonCode, 'bucket_empty');
});

test('peek() reports the same refusals as allow() without mutating state', () => {
  const { breaker, logs } = harness({ bucket: { capacity: 1, refillMs: 10000 } });
  breaker.allow('sess-peek2', 'prompt-peek2');
  assert.equal(breaker.peek('sess-peek2', 'prompt-peek2').reasonCode, 'bucket_empty');

  breaker.open('sess-peek3', 'prompt-peek3', 'transition_unverified');
  logs.length = 0;
  const peeked = breaker.peek('sess-peek3', 'prompt-peek3');
  assert.equal(peeked.ok, false);
  assert.equal(peeked.reasonCode, 'breaker_open');
  assert.equal(breaker.state('sess-peek3', 'prompt-peek3').state, 'open', 'peek must not transition the row');
  assert.deepEqual(logs, [], 'peek must not log a transition');
});

test('peek() does not claim the half_open probe', () => {
  const { breaker, advance } = harness({ ttlMs: 100 });
  breaker.open('sess-peek4', 'prompt-peek4', 'transition_unverified');
  advance(200);
  assert.equal(breaker.peek('sess-peek4', 'prompt-peek4').ok, true);
  assert.equal(breaker.peek('sess-peek4', 'prompt-peek4').ok, true, 'a peek never burns the single probe');
  assert.equal(breaker.allow('sess-peek4', 'prompt-peek4').ok, true, 'the probe is still available to a real attempt');
  assert.equal(breaker.allow('sess-peek4', 'prompt-peek4').ok, false, 'and only one probe is granted');
});
