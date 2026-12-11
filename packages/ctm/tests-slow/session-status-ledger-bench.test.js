'use strict';

// The two elapsed-time verdicts that used to sit in
// tests/session-status-ledger.test.js under its performance describe block live here now.
//
// Why they moved: a nightly run reported
//   "replay took 396.1 ms (<50 ms bound); load took 5217 ms (<1 s)"
// — an elapsed-time verdict on a shared, loaded host is not a property of the code under test
// (it is clock-free), so the budgets leave the gate and the measurement is
// PRINTED here instead. This file is the non-gating tests-slow/ bench lane: it is never selected by
// --commit/--fast/--full and never fails a night on host speed.
//
// This file asserts NO elapsed time. What it does assert is functional: the ledger is a pure
// function of its evidence (the same replay twice serializes identically) and the 200-way run keeps
// every ledger's state its own (each one equals a fresh single-ledger replay of its own rotation).
// The prior gating budgets ride along in the printed payload as `priorBoundMs` so a human comparing
// two runs sees the same numbers the old verdict compared — nothing here compares them.

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { SessionStatusLedger, EVIDENCE } = require('../lib/session-status-ledger');

const T0 = 1_000_000_000_000;
const REPLAY_EVENTS = 10_000;
const LOAD_LEDGERS = 200;
const EVENT_SPACING_MS = 50;

// The same cycle the gating file used: every evidence kind except PROCESS_EXIT.
const KINDS = Object.values(EVIDENCE).filter((k) => k !== EVIDENCE.PROCESS_EXIT);

const mk = () => new SessionStatusLedger({ sessionId: 's1', providerId: 'claude-code', now: T0 });

// One replay of `count` mixed events at `offset` into the kind cycle. Returns the ledger; the call
// site times it, so the measured region stays exactly the loop the night measured.
function replay(offset, count = REPLAY_EVENTS) {
  const l = mk();
  for (let i = 0; i < count; i += 1) {
    l.record(KINDS[(i + offset) % KINDS.length], { at: T0 + i * EVENT_SPACING_MS, meta: { kind: 'input' } });
  }
  return l;
}

const serialized = (l) => JSON.stringify(l, (k, v) => (typeof v === 'function' ? undefined : v));

function report(label, ms, priorBoundMs, extra = {}) {
  console.log(`[bench] ${label}: ${ms.toFixed(1)} ms (prior gating budget ${priorBoundMs} ms) ${JSON.stringify(extra)}`);
}

describe('bench: ledger replay and load (numbers only, no elapsed-time verdict)', () => {
  it('replays 10 000 mixed events and prints the number; the same evidence serializes identically', () => {
    const startedAt = process.hrtime.bigint();
    const first = replay(0);
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    report('replay-10000-events', ms, 50, { events: REPLAY_EVENTS, kinds: KINDS.length });

    // Functional, not timing: the cycle reached a close and an open...
    assert.equal(first.hasClose, true, 'the kind cycle must contain a close-class event');
    assert.equal(first.everTurn, true, 'the kind cycle must contain a turn opener');
    // ...and the ledger is a pure function of that evidence: an identical second replay is identical.
    assert.equal(serialized(replay(0)), serialized(first), 'two identical replays must leave identical ledgers');
    // A read past every event is stable and well formed.
    const verdict = first.verdict(T0 + REPLAY_EVENTS * EVENT_SPACING_MS);
    assert.equal(typeof verdict.status, 'string');
    assert.ok(verdict.status.length > 0 && verdict.reason.length > 0);
    assert.deepEqual(first.verdict(T0 + REPLAY_EVENTS * EVENT_SPACING_MS), verdict, 'a repeated read must not mutate');
  });

  it('runs 200 ledgers x 10 000 mixed events and prints the number; no ledger contaminates another', () => {
    const startedAt = process.hrtime.bigint();
    const ledgers = [];
    for (let n = 0; n < LOAD_LEDGERS; n += 1) ledgers.push(replay(n));
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    report('load-200x10000', ms, 1000, { ledgers: LOAD_LEDGERS, events: LOAD_LEDGERS * REPLAY_EVENTS });

    // Functional, not timing: every rotation got its own open+close...
    for (const [n, l] of ledgers.entries()) {
      assert.equal(l.hasClose, true, `ledger ${n} never closed`);
      assert.equal(l.everTurn, true, `ledger ${n} never opened a turn`);
      assert.equal(l.sessionId, 's1');
    }
    // ...and equals a fresh single-ledger replay of its own rotation (no shared state across the 200).
    for (let n = 0; n < 5; n += 1) {
      assert.equal(serialized(ledgers[n]), serialized(replay(n)), `ledger ${n} differs from its own solo replay`);
    }
    assert.notEqual(ledgers[0], ledgers[1]);
  });
});
