'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { EventSpine, progressProjection } = require('../coding/event-spine');

test('EventSpine emits once and de-dupes by type/call/seq', () => {
  const bus = new EventEmitter();
  const seen = [];
  bus.on('runtime.event', (event) => seen.push(event));
  const spine = new EventSpine({ events: bus, defaults: { sessionId: 's1' }, now: () => '2026-01-01T00:00:00.000Z' });

  spine.emitEvent('tool_started', { toolCallId: 'c1', seq: 1, name: 'read_file' });
  spine.emitEvent('tool_started', { toolCallId: 'c1', seq: 1, name: 'read_file' });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].type, 'tool_started');
  assert.equal(seen[0].payload.name, 'read_file');
});

test('progressProjection forwards unknown events instead of dropping them', () => {
  const emitted = [];
  const spine = new EventSpine({ defaults: { sessionId: 's1' } });
  const dispose = progressProjection(spine, (event) => emitted.push(event));
  spine.emitEvent('permission_requested', { toolCallId: 'c2' });
  dispose();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].type, 'permission_requested');
  assert.equal(emitted[0].phase, 'permission');
});

test('EventSpine accepts verification applicability telemetry', () => {
  const bus = new EventEmitter();
  const seen = [];
  bus.on('runtime.verification.applicability', (event) => seen.push(event));
  const spine = new EventSpine({ events: bus, defaults: { sessionId: 's1' } });
  spine.emitEvent('verification.applicability', {
    shadow: false,
    policy: 'artifact_manifest_v1',
    required: false,
    requiredChecks: [],
    artifactClasses: ['plan'],
    excludedScratchCount: 2,
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].payload.required, false);
});
