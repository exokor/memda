'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isCodingAgentContext,
  resolveAgentRunContext,
} = require('../runtime/agent-run-context');

test('agent run context preserves legacy CTM coding inference with warning', () => {
  const context = resolveAgentRunContext({
    channel: 'ctm-session',
    session_id: 'memda-agent-1',
    context: { ctmSessionId: 'ctm-1' },
  });

  assert.equal(context.agentMode, 'coding');
  assert.equal(context.agentKind, 'memda-coding');
  assert.equal(context.taskType, 'coding');
  assert.equal(context.legacyCodingMode, true);
  assert.equal(context.ctmSessionId, 'ctm-1');
  assert.equal(context.agentSessionId, 'memda-agent-1');
  assert.equal(isCodingAgentContext(context), true);
  assert.ok(context.warnings.some(w => w.code === 'legacy-channel-coding-mode'));
});

test('explicit assistant mode overrides CTM channel mode inference', () => {
  const context = resolveAgentRunContext({
    channel: 'ctm-session',
    agentMode: 'assistant',
    session_id: 'memda-chat-1',
    context: { ctmSessionId: 'ctm-1' },
  });

  assert.equal(context.agentMode, 'assistant');
  assert.equal(context.agentKind, 'memda-chat');
  assert.equal(context.taskType, 'chat');
  assert.equal(context.legacyCodingMode, false);
  assert.equal(isCodingAgentContext(context), false);
});

test('explicit coding mode works on any channel', () => {
  const context = resolveAgentRunContext({
    channel: 'web',
    agentMode: 'coding',
    session_id: 'agent-2',
  });

  assert.equal(context.source, 'web');
  assert.equal(context.agentMode, 'coding');
  assert.equal(context.agentKind, 'memda-coding');
  assert.equal(context.taskType, 'coding');
});

test('agent run context warns when JSONL filename loses agent session identity', () => {
  const context = resolveAgentRunContext({
    channel: 'ctm-session',
    agentKind: 'memda-coding',
    agentSessionId: 'agent-good',
    jsonlPath: '/tmp/rollout-agent-bad.jsonl',
    context: { ctmSessionId: 'ctm-1' },
  });

  assert.equal(context.legacyCodingMode, false);
  assert.ok(context.warnings.some(w => w.code === 'jsonl-agent-session-id-mismatch'));
});
