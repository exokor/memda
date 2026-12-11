'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  recordRuntimeApprovalRequested,
} = require('../lib/runtime-approval-recorder');
const {
  recordRuntimeInputAccepted,
} = require('../lib/runtime-input-recorder');

test('approval persistence waits for the source event before writing its sourceEventId', async () => {
  const calls = [];
  const db = {
    appendRuntimeEvent: async (payload) => {
      calls.push({ action: 'appendRuntimeEvent', payload });
      return { ...payload, eventId: 'stored-source-event' };
    },
    upsertRuntimeApproval: async (payload) => {
      calls.push({ action: 'upsertRuntimeApproval', payload });
      return { ...payload, approvalId: payload.approvalId };
    },
  };

  const result = await recordRuntimeApprovalRequested(db, {
    approvalId: 'approval-1',
    ctmSessionId: 'session-1',
    agentSessionId: 'agent-1',
    prompt: 'Allow this command?',
  });

  assert.deepEqual(calls.map(({ action }) => action), [
    'appendRuntimeEvent',
    'upsertRuntimeApproval',
    'appendRuntimeEvent',
  ]);
  assert.equal(calls[1].payload.sourceEventId, 'stored-source-event');
  assert.equal(calls[2].payload.type, 'canonical_ui_event');
  assert.equal(calls[2].payload.payload.event.type, 'approval.requested');
  assert.equal(calls[2].payload.payload.event.data.approvalId, 'approval-1');
  assert.equal(result.event.eventId, 'stored-source-event');
  assert.equal(result.record.sourceEventId, 'stored-source-event');
});

test('input acceptance returns resolved owner records in write order', async () => {
  const calls = [];
  const db = {
    upsertRuntimeInputEnvelope: async (payload) => {
      calls.push('upsertRuntimeInputEnvelope');
      return { ...payload, stored: true };
    },
    appendRuntimeEvent: async (payload) => {
      calls.push('appendRuntimeEvent');
      return { ...payload, eventId: 'stored-user-input' };
    },
  };

  const result = await recordRuntimeInputAccepted(db, {
    inputId: 'input-1',
    ctmSessionId: 'session-1',
    text: 'hello',
  });

  assert.deepEqual(calls, ['upsertRuntimeInputEnvelope', 'appendRuntimeEvent']);
  assert.equal(result.envelope.stored, true);
  assert.equal(result.event.eventId, 'stored-user-input');
});
