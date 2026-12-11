'use strict';

// The incident store used to drop exactly the numbers that
// decided the sleep-vs-freeze verdict, so the next sleep or freeze could not be diagnosed
// from /api/diagnostics/event-loop. syncIoMsDelta, mainDbMsDelta, offCpuMs,
// offCpuUnexplainedMs and the watchdog worker's measured suspendedMs are kept now.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createEventLoopIncidentStore } = require('../lib/event-loop-incidents');

test('a recorded incident carries the five measured-evidence fields', () => {
  const store = createEventLoopIncidentStore({ now: () => 1_800_000_000_000 });
  const incident = store.record({
    blockedMs: 117143,
    op: '(unknown)',
    evidence: {
      signal: 'off-cpu',
      syncIoMsDelta: 4200,
      mainDbMsDelta: 900,
      offCpuMs: 112943,
      offCpuUnexplainedMs: 107843,
      suspendedMs: 117143,
    },
  });

  assert.equal(incident.evidence.syncIoMsDelta, 4200);
  assert.equal(incident.evidence.mainDbMsDelta, 900);
  assert.equal(incident.evidence.offCpuMs, 112943);
  assert.equal(incident.evidence.offCpuUnexplainedMs, 107843);
  assert.equal(incident.evidence.suspendedMs, 117143);
  assert.equal(incident.evidence.signal, 'off-cpu', 'the pre-existing fields are unchanged');
  assert.ok(Object.isFrozen(incident.evidence), 'evidence stays frozen');
});

test('the new fields are sanitized scalars, never NaN or negative', () => {
  const store = createEventLoopIncidentStore();
  const empty = store.record({ evidence: {} });
  for (const key of ['syncIoMsDelta', 'mainDbMsDelta', 'offCpuMs', 'offCpuUnexplainedMs', 'suspendedMs']) {
    assert.equal(empty.evidence[key], 0, `${key} defaults to 0`);
  }

  const junk = store.record({
    evidence: {
      syncIoMsDelta: 'nonsense',
      mainDbMsDelta: null,
      offCpuMs: -5,
      offCpuUnexplainedMs: Number.NaN,
      suspendedMs: Number.POSITIVE_INFINITY,
    },
  });
  assert.equal(junk.evidence.syncIoMsDelta, 0);
  assert.equal(junk.evidence.mainDbMsDelta, 0);
  assert.equal(junk.evidence.offCpuMs, 0, 'negative values clamp to 0');
  assert.equal(junk.evidence.offCpuUnexplainedMs, 0);
  assert.equal(junk.evidence.suspendedMs, 0);

  const missing = store.record({});
  assert.equal(missing.evidence.suspendedMs, 0, 'a record with no evidence at all still carries the keys');
});
