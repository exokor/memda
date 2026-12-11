'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { createResumeStormBudget, decideAdmission, isLargeTranscript } = require('../lib/resume-admission');

const MB = 1024 * 1024;
const THRESHOLD = 100 * MB;

test('isLargeTranscript is a simple > threshold check', () => {
  assert.equal(isLargeTranscript(50 * MB, THRESHOLD), false);
  assert.equal(isLargeTranscript(100 * MB, THRESHOLD), false, 'exactly at threshold is NOT large');
  assert.equal(isLargeTranscript(101 * MB, THRESHOLD), true);
  assert.equal(isLargeTranscript(0, THRESHOLD), false);
  assert.equal(isLargeTranscript(undefined, THRESHOLD), false);
});

test('decideAdmission: small transcripts are never gated regardless of origin/load', () => {
  for (const origin of ['background', 'user-click']) {
    const d = decideAdmission({ active: 99, limit: 2, origin, transcriptBytes: 10 * MB, thresholdBytes: THRESHOLD });
    assert.deepEqual(d, { gated: false, bypassed: false, wouldQueue: false });
  }
});

test('decideAdmission: background large-transcript resumes queue once active >= limit', () => {
  const under = decideAdmission({ active: 1, limit: 2, origin: 'background', transcriptBytes: 200 * MB, thresholdBytes: THRESHOLD });
  assert.deepEqual(under, { gated: true, bypassed: false, wouldQueue: false });
  const atCap = decideAdmission({ active: 2, limit: 2, origin: 'background', transcriptBytes: 200 * MB, thresholdBytes: THRESHOLD });
  assert.deepEqual(atCap, { gated: true, bypassed: false, wouldQueue: true });
});

test('decideAdmission: user-click large-transcript resumes always bypass (never queue), even at/over cap', () => {
  const d = decideAdmission({ active: 5, limit: 2, origin: 'user-click', transcriptBytes: 500 * MB, thresholdBytes: THRESHOLD });
  assert.deepEqual(d, { gated: true, bypassed: true, wouldQueue: false });
});

test('createResumeStormBudget: small transcripts admit immediately and do not consume the budget', async () => {
  const budget = createResumeStormBudget({ limit: 1, thresholdBytes: THRESHOLD });
  const r1 = await budget.admit({ origin: 'background', transcriptBytes: 10 * MB });
  const r2 = await budget.admit({ origin: 'background', transcriptBytes: 10 * MB });
  assert.equal(r1.gated, false);
  assert.equal(r2.gated, false);
  assert.equal(budget.active, 0, 'small transcripts never touch `active`');
});

test('createResumeStormBudget: background large resumes serialize at the limit; a queued one is released FIFO', async () => {
  const budget = createResumeStormBudget({ limit: 1, thresholdBytes: THRESHOLD });
  const order = [];
  const first = await budget.admit({ origin: 'background', transcriptBytes: 200 * MB });
  assert.equal(first.queued, false);
  assert.equal(budget.active, 1);

  let secondResolved = false;
  const secondPromise = budget.admit({ origin: 'background', transcriptBytes: 300 * MB }).then((r) => {
    secondResolved = true;
    order.push('second');
    return r;
  });
  // Still queued — the first slot hasn't been released yet.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(secondResolved, false, 'second admission is queued behind the held slot');
  assert.equal(budget.pending, 1);

  budget.release(first.ticket); // release the first
  const second = await secondPromise;
  assert.equal(second.queued, true, 'second was admitted only after waiting');
  assert.equal(budget.active, 1, 'hand-off keeps active at the cap, never exceeding it');
  budget.release(second.ticket);
  assert.equal(budget.active, 0);
});

test('createResumeStormBudget: a user-click large resume bypasses the queue but still counts as active while running', async () => {
  const budget = createResumeStormBudget({ limit: 1, thresholdBytes: THRESHOLD });
  const bg = await budget.admit({ origin: 'background', transcriptBytes: 200 * MB });
  assert.equal(bg.queued, false);
  assert.equal(budget.active, 1);

  // A user click for another large resume must NOT wait, even though the background
  // one is still holding the only "logical" slot.
  const uc = await budget.admit({ origin: 'user-click', transcriptBytes: 900 * MB });
  // The bypass property ("never waits") is proved by `bypassed === true` below, not by a
  // wall-clock bound: `decideAdmission` (asserted elsewhere) makes the queue decision
  // synchronously, so `admit()` never enters the FIFO wait path for this call.
  assert.equal(uc.bypassed, true);
  assert.equal(uc.queued, false);
  assert.equal(budget.active, 2, 'the bypass still counts against the budget while running');

  budget.release(bg.ticket); // background finishes
  assert.equal(budget.active, 1);
  budget.release(uc.ticket); // user-click finishes
  assert.equal(budget.active, 0);
});

test('createResumeStormBudget: default concurrency formula — min(2, floor(cores/6)), floor 1', () => {
  // Exercised at the call-site formula level (server.js), not inside this module — this
  // test just pins the module accepts and reports back whatever `limit` it is given.
  for (const limit of [1, 2]) {
    const budget = createResumeStormBudget({ limit, thresholdBytes: THRESHOLD });
    assert.equal(budget.limit, limit);
  }
  // Zero/garbage limit floors to 1 (never zero concurrency).
  assert.equal(createResumeStormBudget({ limit: 0, thresholdBytes: THRESHOLD }).limit, 1);
  assert.equal(createResumeStormBudget({ limit: -3, thresholdBytes: THRESHOLD }).limit, 1);
});

test('queued background admission exposes a ticket that promotion grants immediately', async () => {
  const budget = createResumeStormBudget({ limit: 1, thresholdBytes: THRESHOLD });
  const holder = await budget.admit({ origin: 'background', transcriptBytes: 200 * MB });
  const queuedPromise = budget.admit({ origin: 'background', transcriptBytes: 300 * MB });

  assert.ok(queuedPromise.ticket, 'callers need the ticket before the admission promise resolves');
  assert.equal(queuedPromise.ticket.state, 'queued');
  assert.equal(queuedPromise.ticket.position, 1);
  const promoted = budget.promote(queuedPromise.ticket);
  assert.deepEqual(
    { promoted: promoted.promoted, position: promoted.position },
    { promoted: true, position: 1 },
  );

  const admitted = await queuedPromise;
  assert.equal(admitted.promoted, true);
  assert.equal(admitted.bypassed, true);
  assert.equal(admitted.ticket, queuedPromise.ticket);
  assert.equal(budget.active, 2, 'promotion uses the same over-limit semantics as a fresh user click');
  assert.equal(budget.pending, 0);

  assert.equal(budget.release(holder.ticket), true);
  assert.equal(budget.release(admitted.ticket), true);
  assert.equal(budget.active, 0);
});

test('ticket-aware release is idempotent and cannot hand out a phantom slot', async () => {
  const budget = createResumeStormBudget({ limit: 1, thresholdBytes: THRESHOLD });
  const first = await budget.admit({ origin: 'background', transcriptBytes: 200 * MB });
  const secondPromise = budget.admit({ origin: 'background', transcriptBytes: 300 * MB });

  assert.equal(budget.release(first.ticket), true);
  const second = await secondPromise;
  assert.equal(budget.active, 1);
  assert.equal(budget.release(first.ticket), false, 'double release must be ignored');
  assert.equal(budget.active, 1, 'double release must not consume the second holder');
  assert.equal(budget.release(second.ticket), true);
  assert.equal(budget.active, 0);
});

test('release without the exact holder ticket is refused', async () => {
  const budget = createResumeStormBudget({ limit: 1, thresholdBytes: THRESHOLD });
  const first = await budget.admit({ origin: 'background', transcriptBytes: 200 * MB });
  assert.equal(budget.release(), false);
  assert.equal(budget.release({ ...first.ticket }), false);
  assert.equal(budget.active, 1);
  assert.equal(budget.release(first.ticket), true);
});

test('queue position callbacks advance after promotion and normal drain', async () => {
  const budget = createResumeStormBudget({ limit: 1, thresholdBytes: THRESHOLD });
  const holder = await budget.admit({ origin: 'background', transcriptBytes: 200 * MB });
  const positionsA = [];
  const positionsB = [];
  const queuedA = budget.admit({
    origin: 'background',
    transcriptBytes: 300 * MB,
    onPosition: (position) => positionsA.push(position),
  });
  const queuedB = budget.admit({
    origin: 'background',
    transcriptBytes: 400 * MB,
    onPosition: (position) => positionsB.push(position),
  });

  assert.deepEqual(positionsA, [1]);
  assert.deepEqual(positionsB, [2]);
  budget.promote(queuedA.ticket);
  const promoted = await queuedA;
  assert.deepEqual(positionsA, [1, 0]);
  assert.deepEqual(positionsB, [2, 1]);

  budget.release(holder.ticket);
  assert.deepEqual(positionsB, [2, 1], 'a bypass holder still occupies the only bounded slot');
  budget.release(promoted.ticket);
  const admittedB = await queuedB;
  assert.deepEqual(positionsB, [2, 1, 0]);
  budget.release(admittedB.ticket);
  assert.equal(budget.active, 0);
});
