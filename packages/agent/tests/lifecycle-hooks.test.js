'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LifecycleHookBus } = require('../coding/lifecycle-hooks');
const { RuntimeEventWriter } = require('../coding/runtime-events');

test('LifecycleHookBus emits runtime events, bus events, and middleware onEvent', async () => {
  const transcriptRecords = [];
  const busEvents = [];
  const middlewareEvents = [];
  const lifecycle = new LifecycleHookBus({
    runtimeEvents: new RuntimeEventWriter({
      transcript: { appendPart: (record) => transcriptRecords.push(record) },
      now: () => '2026-05-22T03:00:00.000Z',
      defaults: { sessionId: 's1', cwd: '/tmp/repo' },
    }),
    events: { emit: (name, payload) => busEvents.push({ name, payload }) },
    middleware: {
      async run(hook, ctx, event) {
        middlewareEvents.push({ hook, ctx, event });
      },
    },
  });

  const event = await lifecycle.emit('tool_started', { toolCallId: 'tc-1', name: 'read_file' });

  assert.equal(event.type, 'tool_started');
  assert.equal(transcriptRecords[0].partType, 'runtime_event');
  assert.equal(busEvents.some((item) => item.name === 'lifecycle.tool_started'), true);
  assert.equal(middlewareEvents[0].hook, 'onEvent');
  assert.equal(middlewareEvents[0].event.type, 'lifecycle.tool_started');
});

test('LifecycleHookBus child inherits defaults and overrides per child', async () => {
  const events = [];
  const lifecycle = new LifecycleHookBus({
    runtimeEvents: new RuntimeEventWriter({
      events: { emit: (name, payload) => events.push({ name, payload }) },
      defaults: { sessionId: 's1', provider: 'fake' },
      now: () => '2026-05-22T03:00:00.000Z',
    }),
  });

  await lifecycle.child({ turnId: 'turn-1', model: 'fake-1' }).emit('turn_started', { step: 1 });

  const event = events.find((item) => item.name === 'runtime.event').payload;
  assert.equal(event.sessionId, 's1');
  assert.equal(event.turnId, 'turn-1');
  assert.equal(event.provider, 'fake');
  assert.equal(event.model, 'fake-1');
});
