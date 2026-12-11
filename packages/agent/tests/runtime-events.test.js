'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RuntimeEventValidationError,
  RuntimeEventWriter,
  createRuntimeEvent,
} = require('../coding/runtime-events');

test('createRuntimeEvent validates required fields and known event types', () => {
  assert.throws(() => createRuntimeEvent({ sessionId: 's1' }), RuntimeEventValidationError);
  assert.throws(() => createRuntimeEvent({ type: 'made_up', sessionId: 's1' }), /unknown runtime event type/);

  const evt = createRuntimeEvent({
    type: 'session_started',
    sessionId: 's1',
    payload: { cwd: '/tmp/project' },
    timestamp: '2026-05-22T00:00:00.000Z',
  });

  assert.equal(evt.type, 'session_started');
  assert.equal(evt.session_id, 's1');
  assert.match(evt.hash, /^sha256:/);
});

test('verification applicability is a known runtime event with a truthful active-policy schema', () => {
  const payload = {
    shadow: false,
    policy: 'artifact_manifest_v1',
    required: true,
    requiredChecks: ['project_verifier'],
    artifactClasses: ['source_code'],
    excludedScratchCount: 2,
  };
  const event = createRuntimeEvent({
    type: 'verification.applicability',
    sessionId: 's1',
    payload,
  });
  assert.deepEqual(event.payload, payload);

  for (const invalid of [
    { ...payload, shadow: 'yes' },
    { ...payload, policy: '' },
    { ...payload, required: 'yes' },
    { ...payload, requiredChecks: [] },
    { ...payload, artifactClasses: [null] },
    { ...payload, excludedScratchCount: -1 },
  ]) {
    assert.throws(() => createRuntimeEvent({
      type: 'verification.applicability', sessionId: 's1', payload: invalid,
    }), RuntimeEventValidationError);
  }
});

test('runtime events redact secret-like keys and values before persistence', () => {
  const fakeKey = ['sk', 'secretsecretsecret'].join('-');
  const evt = createRuntimeEvent({
    type: 'tool_requested',
    sessionId: 's1',
    payload: {
      input: {
        command: `curl -H "Authorization: Bearer ${fakeKey}" https://example.com`,
        ['api_' + 'token']: 'should-not-persist',
        nested: { ['pass' + 'word']: 'placeholder' },
      },
    },
  });

  assert.equal(evt.payload.input.api_token, '[REDACTED]');
  assert.equal(evt.payload.input.nested.password, '[REDACTED]');
  assert.match(evt.payload.input.command, /\[REDACTED\]/);
  assert.ok(evt.redactions.includes('input.api_token'));
  assert.ok(evt.redactions.includes('input.nested.password'));
});

test('RuntimeEventWriter appends transcript event and emits bus event', () => {
  const records = [];
  const emitted = [];
  const writer = new RuntimeEventWriter({
    transcript: {
      appendRuntimeEvent(data, opts) {
        records.push({ data, opts });
      },
    },
    events: {
      emit(name, payload) {
        emitted.push({ name, payload });
      },
    },
    now: () => '2026-05-22T01:02:03.000Z',
    defaults: { sessionId: 's1', cwd: '/tmp/project', provider: 'fake', model: 'fake-1' },
  });

  const evt = writer.emit({ type: 'turn_started', turnId: 'turn-1', payload: { step: 1 } });

  assert.equal(evt.timestamp, '2026-05-22T01:02:03.000Z');
  assert.equal(records.length, 1);
  assert.equal(records[0].data.type, 'turn_started');
  assert.deepEqual(records[0].data.data, { step: 1 });
  assert.equal(records[0].opts.timestamp, '2026-05-22T01:02:03.000Z');
  assert.equal(emitted[0].name, 'runtime.event');
  assert.equal(emitted[1].name, 'runtime.turn_started');
});
