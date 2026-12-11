'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeAdapter,
  normalizeInputEnvelope,
  normalizeRouteSnapshot,
  normalizeRuntimeEvent,
  normalizeApprovalRecord,
} = require('../lib/runtime-contract');

test('runtime contract normalizes provider aliases and required ids', () => {
  assert.equal(normalizeAdapter('Memda'), 'memda');
  assert.equal(normalizeAdapter('claude-code'), 'claude');
  assert.equal(normalizeAdapter('Gemini CLI'), 'unknown');
  assert.equal(normalizeAdapter('gemini-cli'), 'gemini');

  const event = normalizeRuntimeEvent({
    ctm_session_id: 'ctm-1',
    agent_session_id: 'agent-1',
    turn_id: 'turn-1',
    adapter: 'Memda',
    event_type: 'assistant_message',
    payload_json: '{"text":"hello"}',
    created_at_ms: 123,
  });
  assert.equal(event.ctmSessionId, 'ctm-1');
  assert.equal(event.agentSessionId, 'agent-1');
  assert.equal(event.turnId, 'turn-1');
  assert.equal(event.adapter, 'memda');
  assert.equal(event.type, 'assistant_message');
  assert.deepEqual(event.payload, { text: 'hello' });
  assert.match(event.eventId, /^evt_/);
  assert.match(event.idempotencyKey, /^memda:ctm-1:agent-1:turn-1:assistant_message:/);
});

test('runtime contract keeps input envelopes bounded and typed', () => {
  const input = normalizeInputEnvelope({
    input_id: 'input-1',
    sessionId: 'ctm-2',
    mode: 'steer',
    source: 'mobile',
    text: 'hello',
    attachments_json: '[{"path":"/tmp/a.png"}]',
    result: 'delivered',
    result_reason: 'sent',
  });
  assert.equal(input.inputId, 'input-1');
  assert.equal(input.ctmSessionId, 'ctm-2');
  assert.equal(input.mode, 'steer');
  assert.equal(input.source, 'mobile');
  assert.equal(input.result, 'delivered');
  assert.deepEqual(input.attachments, [{ path: '/tmp/a.png' }]);
});

test('runtime contract captures model route and approval snapshots', () => {
  const route = normalizeRouteSnapshot({
    ctmSessionId: 'ctm-3',
    turnId: 'turn-3',
    requestedModel: 'gpt-5.5',
    resolved_model: 'gpt-5.5',
    provider: 'openai',
    connectionLayer: 'portkey',
    routeSource: 'session_override',
    supports_images: true,
  });
  assert.equal(route.ctmSessionId, 'ctm-3');
  assert.equal(route.connectionLayer, 'portkey');
  assert.equal(route.routeSource, 'session_override');
  assert.equal(route.supportsImages, true);

  const approval = normalizeApprovalRecord({
    ctmSessionId: 'ctm-4',
    approvalId: 'approval-4',
    status: 'approved',
    tool_name: 'bash',
    decision: 'allow',
  });
  assert.equal(approval.approvalId, 'approval-4');
  assert.equal(approval.status, 'approved');
  assert.equal(approval.toolName, 'bash');
});
