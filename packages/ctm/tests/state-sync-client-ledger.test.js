'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createClientStateSyncLedger } = require('../lib/state-sync/client-ledger');

test('per-client ledger retains socket generation and first missing boundary', () => {
  let now = 100;
  const ledger = createClientStateSyncLedger({ now: () => now, limit: 4 });
  ledger.noteDelivered({ clientId: 'c1', socketGeneration: 3, sessionId: 's1', seq: 8, bufferedAmount: 128 });
  now = 150;
  ledger.noteAckReceived({ clientId: 'c1', socketGeneration: 3, sessionId: 's1', seq: 7 });
  const row = ledger.snapshotForClient('c1', 3).sessions[0];
  assert.equal(row.deliveredSeq, 8);
  assert.equal(row.ackReceivedSeq, 7);
  assert.equal(row.firstMissingBoundary, 'terminal_delivery_gap');
  assert.equal(row.socketGeneration, 3);
});

test('a new socket generation does not inherit an old ACK', () => {
  const ledger = createClientStateSyncLedger();
  ledger.noteDelivered({ clientId: 'c1', socketGeneration: 1, sessionId: 's1', seq: 2 });
  ledger.noteAckReceived({ clientId: 'c1', socketGeneration: 1, sessionId: 's1', seq: 2 });
  ledger.noteDelivered({ clientId: 'c1', socketGeneration: 2, sessionId: 's1', seq: 3 });
  assert.equal(ledger.snapshotForClient('c1', 2).sessions[0].ackReceivedSeq, 0);
});

test('socket bufferedAmount is a current gauge rather than a lifetime maximum', () => {
  const ledger = createClientStateSyncLedger();
  ledger.noteDelivered({ clientId: 'c1', socketGeneration: 1, sessionId: 's1', seq: 1, bufferedAmount: 4096 });
  ledger.mergeClientSnapshot({ clientId: 'c1', socketGeneration: 1, sessionId: 's1', deliveredSeq: 1, bufferedAmount: 0 });
  assert.equal(ledger.snapshotForClient('c1', 1).sessions[0].bufferedAmount, 0);
});

test('latest session row finds the named delivery client before the first ACK', () => {
  let now = 10;
  const ledger = createClientStateSyncLedger({ now: () => now++ });
  ledger.noteDelivered({ clientId: 'client-a', socketGeneration: 4, sessionId: 'session-1', seq: 9 });
  ledger.noteDelivered({ clientId: 'client-b', socketGeneration: 2, sessionId: 'session-2', seq: 3 });
  // clientId is now REQUIRED -- a
  // session-wide "newest row" is not a fact about any one viewer.
  const row = ledger.latestForSession('session-1', 'client-a');
  assert.equal(row.clientId, 'client-a');
  assert.equal(row.socketGeneration, 4);
  assert.equal(row.firstMissingBoundary, 'terminal_delivery_gap');
});

test('latestForSession throws on an empty clientId', () => {
  const ledger = createClientStateSyncLedger();
  ledger.noteDelivered({ clientId: 'client-a', socketGeneration: 1, sessionId: 'session-1', seq: 1 });
  assert.throws(() => ledger.latestForSession('session-1', ''), TypeError);
  assert.throws(() => ledger.latestForSession('session-1'), TypeError);
});

// A row whose causal fields were
// inferred (never actually observed -- e.g. an ACK arriving with no prior received/applied
// event) must say so, not present the inferred numbers as if they were witnessed.
test('a causality-repaired row carries inferred:true and names the inferred fields', () => {
  const ledger = createClientStateSyncLedger();
  const identity = { clientId: 'c1', socketGeneration: 1, sessionId: 's1', seq: 5 };
  ledger.noteDelivered({ ...identity, frameBytes: 100 });
  const row = ledger.noteAckReceived(identity);
  assert.equal(row.inferred, true);
  assert.ok(Array.isArray(row.inferredFields) && row.inferredFields.length > 0);
  for (const field of row.inferredFields) {
    assert.ok(
      ['deliveredSeq', 'receivedSeq', 'applyStartedSeq', 'appliedSeq', 'renderedSeq', 'ackSentSeq'].includes(field),
      `unexpected inferred field: ${field}`,
    );
  }
  const snapshotRow = ledger.snapshotForClient('c1', 1).sessions[0];
  assert.equal(snapshotRow.inferred, true);
  assert.deepEqual(snapshotRow.inferredFields, row.inferredFields);
});

test('a fresh row defaults to inferred:false', () => {
  const ledger = createClientStateSyncLedger();
  ledger.noteDelivered({ clientId: 'c1', socketGeneration: 1, sessionId: 's1', seq: 1 });
  const row = ledger.snapshotForClient('c1', 1).sessions[0];
  assert.equal(row.inferred, false);
  assert.deepEqual(row.inferredFields, []);
});

test('received and painted receipts do not advance the applied baseline', () => {
  const ledger = createClientStateSyncLedger();
  const identity = { clientId: 'c1', socketGeneration: 4, sessionId: 's1', seq: 6 };
  ledger.noteDelivered({ ...identity, frameKind: 'interactive-keyframe', frameBytes: 200 });
  ledger.noteReceived({
    ...identity,
    queuedBytes: 400,
    queueDepth: 2,
    outstandingBytes: 900,
    reservedInteractiveBytes: 128,
  });
  ledger.notePainted({ ...identity, activeLoafMs: 51 });
  let row = ledger.snapshotForClient('c1', 4).sessions[0];
  assert.equal(row.receivedSeq, 6);
  assert.equal(row.paintedSeq, 6);
  assert.equal(row.appliedSeq, 0);
  assert.equal(row.ackReceivedSeq, 0);
  assert.equal(row.outstandingBytes, 900);
  assert.equal(row.reservedInteractiveBytes, 128);

  ledger.noteApplied(identity);
  ledger.noteAckReceived(identity);
  row = ledger.snapshotForClient('c1', 4).sessions[0];
  assert.equal(row.appliedSeq, 6);
  assert.equal(row.ackReceivedSeq, 6);
});

test('authoritative ACK can advance applied independently of rate-limited receipts', () => {
  const ledger = createClientStateSyncLedger();
  const event = { clientId: 'c1', socketGeneration: 3, sessionId: 's1', seq: 11 };
  ledger.noteDelivered(event);
  ledger.noteApplied(event);
  ledger.noteAckReceived(event);
  const row = ledger.snapshotForClient('c1', 3).sessions[0];
  assert.equal(row.appliedSeq, 11);
  assert.equal(row.ackReceivedSeq, 11);
});

test('server-received ACK causally closes every non-paint boundary', () => {
  const ledger = createClientStateSyncLedger();
  const identity = {
    clientId: 'c1', socketGeneration: 3, sessionId: 's1', seq: 14, gridRevision: 9,
  };
  ledger.noteDelivered({ ...identity, frameBytes: 128 });
  ledger.noteAckReceived(identity);
  const row = ledger.snapshotForClient('c1', 3).sessions[0];
  for (const field of [
    'deliveredSeq', 'receivedSeq', 'applyStartedSeq', 'appliedSeq',
    'renderedSeq', 'ackSentSeq', 'ackReceivedSeq',
  ]) assert.equal(row[field], 14, field);
  assert.equal(row.appliedRevision, 9);
  assert.deepEqual(row.inFlight, []);
  assert.equal(row.firstMissingBoundary, '');
  assert.ok(row.causalityRepairs >= 1);
});

test('snapshot causality normalization is monotonic and identity-local', () => {
  const ledger = createClientStateSyncLedger();
  ledger.mergeClientSnapshot({
    clientId: 'c1', socketGeneration: 2, sessionId: 's1',
    deliveredSeq: 3, ackReceivedSeq: 7,
  });
  ledger.noteAckReceived({ clientId: 'c1', socketGeneration: 1, sessionId: 's1', seq: 11 });
  const current = ledger.snapshotForClient('c1', 2).sessions[0];
  assert.equal(current.deliveredSeq, 7);
  assert.equal(current.ackSentSeq, 7);
  assert.equal(current.firstMissingBoundary, '');
  assert.equal(ledger.snapshotForClient('c1', 1).sessions[0].ackReceivedSeq, 11);
});

test('tracks revision ownership and releases a disconnected socket generation', () => {
  const ledger = createClientStateSyncLedger();
  const identity = { clientId: 'c1', socketGeneration: 3, sessionId: 's1' };
  ledger.noteSubscription({ ...identity, visibility: 'visible', focused: true });
  ledger.noteDelivered({ ...identity, seq: 11, gridRevision: 7, frameKind: 'diff', frameBytes: 120 });
  let row = ledger.snapshotForClient('c1', 3).sessions[0];
  assert.deepEqual(row.inFlight, [{ seq: 11, gridRevision: 7, bytes: 120, kind: 'diff', sentAt: row.inFlight[0].sentAt }]);
  assert.equal(row.visibility, 'visible');
  assert.equal(row.focused, true);

  ledger.noteApplied({ ...identity, seq: 11, gridRevision: 7 });
  row = ledger.snapshotForClient('c1', 3).sessions[0];
  assert.equal(row.appliedRevision, 7);
  assert.deepEqual(row.inFlight, []);
  assert.equal(ledger.clearClient('c1', 3), 1);
  assert.deepEqual(ledger.snapshotForClient('c1', 3).sessions, []);
});

// mergeClientSnapshot
// mirrors the client apply supervisor's own snapshot() and its last rejected disposition onto
// the ledger row. The health beat's sanitizer (lib/client-health-ingest.js sanitizeStateSync)
// already bounds applySupervisor's sub-fields before this ever runs (server.js:60768 feeds
// mergeClientSnapshot from envelope.stateSync, the sanitized array) -- this ledger stays a
// straight copy for that shape, but owns its OWN bound on lastRejectDisposition (a bare string,
// not nested under the sanitizer's per-field caps for this exact key).
test('mergeClientSnapshot copies applySupervisor (all six fields) and bounds lastRejectDisposition to 64 chars', () => {
  const ledger = createClientStateSyncLedger();
  const applySupervisor = {
    state: 'poisoned',
    generation: 3,
    currentAgeMs: 120,
    candidatePresent: true,
    candidateAgeMs: 40,
    reason: 'timed_out',
  };
  ledger.mergeClientSnapshot({
    clientId: 'c1', socketGeneration: 1, sessionId: 's1',
    applySupervisor,
    lastRejectDisposition: 'x'.repeat(100),
  });
  const row = ledger.snapshotForClient('c1', 1).sessions[0];
  assert.deepEqual(row.applySupervisor, applySupervisor);
  assert.equal(row.lastRejectDisposition.length, 64);
  assert.equal(row.lastRejectDisposition, 'x'.repeat(64));
});

test('mergeClientSnapshot: a snapshot without applySupervisor/lastRejectDisposition leaves prior values untouched', () => {
  const ledger = createClientStateSyncLedger();
  const applySupervisor = {
    state: 'applying', generation: 1, currentAgeMs: 5,
    candidatePresent: false, candidateAgeMs: 0, reason: '',
  };
  ledger.mergeClientSnapshot({
    clientId: 'c1', socketGeneration: 1, sessionId: 's1',
    applySupervisor, lastRejectDisposition: 'rejected-apply-owner-unavailable',
  });
  // A later beat with neither field present (e.g. a session with no supervisor yet, or one that
  // hasn't NACKed since) must not clobber the previously recorded values.
  ledger.mergeClientSnapshot({
    clientId: 'c1', socketGeneration: 1, sessionId: 's1', deliveredSeq: 5,
  });
  const row = ledger.snapshotForClient('c1', 1).sessions[0];
  assert.deepEqual(row.applySupervisor, applySupervisor);
  assert.equal(row.lastRejectDisposition, 'rejected-apply-owner-unavailable');
  assert.equal(row.deliveredSeq, 5);
});

test('mergeClientSnapshot: an explicit null applySupervisor clears a previously recorded one', () => {
  const ledger = createClientStateSyncLedger();
  ledger.mergeClientSnapshot({
    clientId: 'c1', socketGeneration: 1, sessionId: 's1',
    applySupervisor: { state: 'idle', generation: 1, currentAgeMs: 0, candidatePresent: false, candidateAgeMs: 0, reason: '' },
  });
  ledger.mergeClientSnapshot({
    clientId: 'c1', socketGeneration: 1, sessionId: 's1', applySupervisor: null,
  });
  const row = ledger.snapshotForClient('c1', 1).sessions[0];
  assert.equal(row.applySupervisor, null);
});

test('a fresh row defaults to applySupervisor:null and lastRejectDisposition:""', () => {
  const ledger = createClientStateSyncLedger();
  ledger.noteDelivered({ clientId: 'c1', socketGeneration: 1, sessionId: 's1', seq: 1 });
  const row = ledger.snapshotForClient('c1', 1).sessions[0];
  assert.equal(row.applySupervisor, null);
  assert.equal(row.lastRejectDisposition, '');
});

// Main measures the frame's main-side round trip from the ledger's own sentAt, which
// noteAckReceived then forgets -- so sentAtFor must answer BEFORE the ack and 0 after.
test('sentAtFor returns the delivered entry sentAt before the ack, and 0 after / for unknown keys', () => {
  let now = 1000;
  const ledger = createClientStateSyncLedger({ now: () => now, limit: 4 });
  ledger.noteDelivered({ clientId: 'c1', socketGeneration: 3, sessionId: 's1', seq: 8 });
  assert.equal(ledger.sentAtFor({ clientId: 'c1', socketGeneration: 3, sessionId: 's1', seq: 8 }), 1000);

  // move the clock so a later delivery is distinguishable, then ack only through seq 8
  now = 2500;
  ledger.noteDelivered({ clientId: 'c1', socketGeneration: 3, sessionId: 's1', seq: 9 });
  assert.equal(ledger.sentAtFor({ clientId: 'c1', socketGeneration: 3, sessionId: 's1', seq: 9 }), 2500);
  ledger.noteAckReceived({ clientId: 'c1', socketGeneration: 3, sessionId: 's1', seq: 8 });
  assert.equal(
    ledger.sentAtFor({ clientId: 'c1', socketGeneration: 3, sessionId: 's1', seq: 8 }),
    0,
    'the acked seq is retired from inFlight',
  );
  assert.equal(ledger.sentAtFor({ clientId: 'c1', socketGeneration: 3, sessionId: 's1', seq: 9 }), 2500);

  // unknown delivery / generation / seq / no event at all -> 0, never a created row
  assert.equal(ledger.sentAtFor({ clientId: 'c1', socketGeneration: 4, sessionId: 's1', seq: 9 }), 0);
  assert.equal(ledger.sentAtFor({ clientId: 'c2', socketGeneration: 3, sessionId: 's1', seq: 9 }), 0);
  assert.equal(ledger.sentAtFor({ clientId: 'c1', socketGeneration: 3, sessionId: 'other', seq: 9 }), 0);
  assert.equal(ledger.sentAtFor({ clientId: 'c1', socketGeneration: 3, sessionId: 's1', seq: 7 }), 0);
  assert.equal(ledger.sentAtFor(), 0);
  assert.equal(ledger.snapshotForClient('unknown', 9).sessions.length, 0, 'sentAtFor never creates a row');
});
