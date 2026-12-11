'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  Confidence,
  EventName,
  EventStatus,
  FailureClass,
  Provenance,
  createLaneEvent,
  createLaneEventPart,
  isTerminalEvent,
} = require('../coding/lane-events');
const { reconcileEvents } = require('../coding/event-reconciler');

test('createLaneEvent normalizes status, provenance, confidence, and terminal fingerprint', () => {
  const event = createLaneEvent({
    name: EventName.SESSION_FAILED,
    sessionId: 's1',
    reason: 'provider failed',
    failureClass: FailureClass.PROVIDER,
    provenance: 'replay',
    confidence: 'certain',
    timestamp: '2026-05-08T10:00:00.000Z',
  });

  assert.equal(event.status, EventStatus.FAILED);
  assert.equal(event.provenance, Provenance.REPLAY);
  assert.equal(event.confidence, Confidence.CERTAIN);
  assert.equal(event.failureClass, FailureClass.PROVIDER);
  assert.equal(isTerminalEvent(event), true);
  assert.equal(event.terminalFingerprint.length, 24);
});

test('reconcileEvents dedupes terminal events and ignores weak non-terminal transport after finish', () => {
  const finished = createLaneEvent({
    id: 'a',
    seq: 2,
    name: EventName.SESSION_FINISHED,
    sessionId: 's1',
    confidence: Confidence.HIGH,
    timestamp: '2026-05-08T10:00:02.000Z',
  });
  const duplicate = { ...finished, id: 'b' };
  const staleTransport = createLaneEvent({
    id: 'c',
    seq: 3,
    name: EventName.SESSION_RUNNING,
    sessionId: 's1',
    provenance: Provenance.TRANSPORT,
    confidence: Confidence.LOW,
    timestamp: '2026-05-08T10:00:03.000Z',
  });

  const state = reconcileEvents([
    createLaneEvent({ seq: 1, name: EventName.SESSION_RUNNING, sessionId: 's1' }),
    finished,
    duplicate,
    staleTransport,
  ]);

  assert.equal(state.status, EventStatus.FINISHED);
  assert.equal(state.isTerminal, true);
  assert.equal(state.ignored.some((entry) => entry.reason === 'duplicate-terminal'), true);
  assert.equal(state.ignored.some((entry) => entry.event.id === 'c'), true);
});

test('reconcileEvents accepts transcript lane_event parts', () => {
  const part = createLaneEventPart({
    name: EventName.SESSION_BLOCKED,
    sessionId: 's2',
    reason: 'waiting for permission',
  });
  const state = reconcileEvents([part]);

  assert.equal(state.sessionId, 's2');
  assert.equal(state.status, EventStatus.BLOCKED);
  assert.equal(state.blocked[0].reason, 'waiting for permission');
});
